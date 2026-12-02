import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../../config/prisma.service';
import { RedisService } from '../../config/redis.service';
import { BunnyService, BunnyVideo, StreamApiKeyMissingError } from './bunny.service';
import { KinescopeService } from './kinescope.service';

/** The Bunny video is still encoding: try again later, nothing is wrong. */
export class BunnyNotReadyError extends BadRequestException {
  constructor() {
    super('Bunny видеог хөрвүүлж дуусаагүй байна. Дууссаны дараа дахин оролдоно уу.');
  }
}

/** How long Kinescope gets to download the Bunny file. */
const SOURCE_URL_TTL_SECONDS = 48 * 3600;
/** Holds one copy at a time per movie, so a double click can't import twice. */
const COPY_LOCK_SECONDS = 120;
/** Kinescope states of an import that will never finish: the copy is discarded and made again. */
export const FAILED_COPY_STATUSES = new Set(['error', 'aborted']);

export interface KinescopeCopyResult {
  movieId: string;
  kinescopeVideoId: string;
  /** False when the movie already had a copy and only subtitles were synced. */
  created: boolean;
  subtitlesCopied: string[];
  subtitleErrors: string[];
}

/**
 * Copies titles from Bunny to Kinescope's DRM project, for the web.
 *
 * Kinescope imports the Bunny file by URL, so the bytes never pass through
 * this API. The Bunny video stays: the mobile app keeps playing it natively.
 * Running it again on a copied movie only re-syncs its subtitles.
 */
@Injectable()
export class KinescopeCopyService {
  private readonly logger = new Logger(KinescopeCopyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly bunny: BunnyService,
    private readonly kinescope: KinescopeService,
  ) {}

  async summary() {
    const withVideo = { videoId: { not: '' } };
    const [total, copied, ready] = await Promise.all([
      this.prisma.movie.count({ where: withVideo }),
      this.prisma.movie.count({ where: { ...withVideo, kinescopeVideoId: { not: null } } }),
      this.prisma.movie.count({ where: { ...withVideo, kinescopeReady: true } }),
    ]);
    return { total, copied, ready, remaining: total - copied, configured: this.kinescope.isConfigured() };
  }

  /** Movies still without a Kinescope copy, most watched first. */
  async pending(limit: number) {
    return this.prisma.movie.findMany({
      where: { videoId: { not: '' }, kinescopeVideoId: null },
      orderBy: [{ viewCount: 'desc' }, { createdAt: 'asc' }],
      take: Math.min(Math.max(limit, 1), 100),
      select: { id: true, title: true },
    });
  }

  async copyMovie(movieId: string): Promise<KinescopeCopyResult> {
    if (!this.kinescope.isConfigured()) {
      throw new BadRequestException('Kinescope тохируулаагүй байна (KINESCOPE_API_TOKEN / KINESCOPE_PARENT_ID).');
    }
    if (!(await this.redis.setIfAbsent(`kinescope:copy:${movieId}`, '1', COPY_LOCK_SECONDS))) {
      throw new ConflictException('Энэ киног хуулж байна, түр хүлээнэ үү.');
    }
    try {
      // Read under the lock: the admin panel and the worker may race on a movie
      const movie = await this.prisma.movie.findUnique({
        where: { id: movieId },
        select: { id: true, title: true, videoId: true, kinescopeVideoId: true, kinescopeReady: true },
      });
      if (!movie) throw new NotFoundException('Кино олдсонгүй.');
      if (!movie.videoId) throw new BadRequestException('Энэ кинонд Bunny видео алга.');

      let kinescopeVideoId = movie.kinescopeVideoId;
      // A copy whose import failed is made again rather than kept forever
      if (kinescopeVideoId && !movie.kinescopeReady && (await this.copyFailed(kinescopeVideoId))) {
        await this.discardFailedCopy(movie.id, kinescopeVideoId);
        kinescopeVideoId = null;
      }
      const created = !kinescopeVideoId;

      if (!kinescopeVideoId) {
        const video = await this.bunnyVideo(movie.videoId);
        if (!(video.status === 4 || video.status >= 7)) throw new BunnyNotReadyError();
        const source = this.bunny.getCopySourceUrl(video, SOURCE_URL_TTL_SECONDS);
        if (!source) {
          throw new BadRequestException('Bunny дээр татаж болох эх файл (original эсвэл MP4) алга.');
        }
        kinescopeVideoId = await this.kinescope.importFromUrl(source, movie.title, `1mindrama-${movie.id}`);
        await this.prisma.movie.update({ where: { id: movie.id }, data: { kinescopeVideoId, kinescopeReady: false } });
        await this.redis.del(`movie:${movie.id}`);
      }

      const { copied, errors } = await this.copySubtitles(movie.videoId, kinescopeVideoId);
      return { movieId: movie.id, kinescopeVideoId, created, subtitlesCopied: copied, subtitleErrors: errors };
    } finally {
      await this.redis.del(`kinescope:copy:${movieId}`);
    }
  }

  /**
   * Kinescope's processing state of a movie's copy, for the admin list.
   * Also marks the copy ready when it is done: the fallback for a missed
   * webhook.
   */
  async copyStatus(movieId: string) {
    const movie = await this.prisma.movie.findUnique({
      where: { id: movieId },
      select: { kinescopeVideoId: true, kinescopeReady: true },
    });
    if (!movie?.kinescopeVideoId) return { kinescopeVideoId: null, status: null, ready: false };
    const video = await this.kinescope.getVideo(movie.kinescopeVideoId);
    if (!movie.kinescopeReady && FAILED_COPY_STATUSES.has(video.status)) {
      // The admin row goes back to its copy button
      await this.discardFailedCopy(movieId, movie.kinescopeVideoId);
      return { kinescopeVideoId: null, status: video.status, ready: false };
    }
    let ready = movie.kinescopeReady;
    if (video.status === 'done' && !ready) ready = await this.markReady(movie.kinescopeVideoId);
    return { kinescopeVideoId: movie.kinescopeVideoId, status: video.status, progress: video.progress ?? null, ready };
  }

  /** True when Kinescope gave up on the import, or the video no longer exists there. */
  private async copyFailed(kinescopeVideoId: string): Promise<boolean> {
    try {
      return FAILED_COPY_STATUSES.has((await this.kinescope.getVideo(kinescopeVideoId)).status);
    } catch (e) {
      if (axios.isAxiosError(e) && e.response?.status === 404) return true;
      throw e;
    }
  }

  /**
   * Drop a copy Kinescope failed to import (e.g. Bunny refused the download):
   * delete it there and unlink it, so the title counts as not copied again.
   */
  async discardFailedCopy(movieId: string, kinescopeVideoId: string): Promise<void> {
    await this.kinescope.deleteVideo(kinescopeVideoId);
    await this.prisma.movie.updateMany({
      where: { id: movieId, kinescopeVideoId },
      data: { kinescopeVideoId: null, kinescopeReady: false },
    });
    await this.redis.del(`movie:${movieId}`);
    this.logger.warn(`Discarded failed Kinescope copy ${kinescopeVideoId} of movie ${movieId}`);
  }

  /** Copies Kinescope still processes: the scheduler's fallback for missed webhooks. */
  async unready(limit: number) {
    return this.prisma.movie.findMany({
      where: { kinescopeVideoId: { not: null }, kinescopeReady: false },
      orderBy: { updatedAt: 'asc' },
      take: limit,
      select: { id: true, kinescopeVideoId: true },
    });
  }

  /**
   * Kinescope says a video finished processing (webhook or status check):
   * from now on the web plays it. Returns whether a movie was switched.
   */
  async markReady(kinescopeVideoId: string): Promise<boolean> {
    const { count } = await this.prisma.movie.updateMany({
      where: { kinescopeVideoId, kinescopeReady: false },
      data: { kinescopeReady: true },
    });
    if (count > 0) {
      this.logger.log(`Kinescope copy ${kinescopeVideoId} is ready; the web now plays it`);
      await this.redis.flushPattern('movie:*');
      await this.redis.flushPattern('movies:*');
    }
    return count > 0 || (await this.prisma.movie.count({ where: { kinescopeVideoId, kinescopeReady: true } })) > 0;
  }

  private async bunnyVideo(videoId: string): Promise<BunnyVideo> {
    try {
      return await this.bunny.getVideo(videoId);
    } catch (e) {
      if (e instanceof StreamApiKeyMissingError) {
        throw new ServiceUnavailableException('Bunny Stream API key тохируулаагүй (BUNNY_STREAM_API_KEY).');
      }
      throw e;
    }
  }

  private async copySubtitles(bunnyVideoId: string, kinescopeVideoId: string) {
    const copied: string[] = [];
    const errors: string[] = [];
    let captions: { srclang: string; label: string }[] = [];
    try {
      captions = await this.bunny.listCaptions(bunnyVideoId);
    } catch (e) {
      errors.push(`Bunny хадмалын жагсаалт: ${(e as Error).message}`);
    }
    for (const c of captions) {
      try {
        const vtt = await this.bunny.getCaptionText(bunnyVideoId, c.srclang);
        await this.kinescope.uploadSubtitle(kinescopeVideoId, c.srclang, c.label, vtt);
        copied.push(c.srclang);
      } catch (e) {
        this.logger.warn(`Subtitle ${c.srclang} copy to Kinescope ${kinescopeVideoId} failed: ${(e as Error).message}`);
        errors.push(`${c.srclang}: ${(e as Error).message}`);
      }
    }
    return { copied, errors };
  }
}
