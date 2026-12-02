import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { RedisService } from '../../config/redis.service';
import { KinescopeService } from './kinescope.service';
import { BunnyNotReadyError, FAILED_COPY_STATUSES, KinescopeCopyService } from './kinescope-copy.service';

const RUN_LOCK_KEY = 'kinescope:auto-copy:lock';
const RUN_LOCK_SECONDS = 9 * 60;
/** Titles sent to Kinescope per run (every 10 min). */
const COPIES_PER_RUN = 10;
/** Copies checked per run for a missed "done" webhook or a failed import. */
const READY_CHECKS_PER_RUN = 100;
/** A title whose import failed this many times in a week stops being retried for a day. */
const MAX_IMPORT_FAILURES = 3;
const errorsKey = (movieId: string) => `kinescope:copy-errors:${movieId}`;
/** A title that failed to copy (not just "Bunny still encoding") is skipped this long. */
const FAILED_SKIP_SECONDS = 24 * 3600;
const failedKey = (movieId: string) => `kinescope:copy-failed:${movieId}`;

/**
 * Worker job (WORKER=true): keeps every title's Kinescope DRM copy in place
 * without anyone clicking. Every 10 minutes it
 * 1. marks copies ready that Kinescope finished but whose webhook we missed
 *    (e.g. it arrived during a deploy), and
 * 2. copies titles that have a finished Bunny video but no copy yet: new
 *    uploads, replaced videos, and the backlog, most watched first.
 * Off unless KINESCOPE_AUTO_COPY=true.
 */
@Injectable()
export class KinescopeCopyScheduler {
  private readonly logger = new Logger(KinescopeCopyScheduler.name);

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly kinescope: KinescopeService,
    private readonly copies: KinescopeCopyService,
  ) {}

  @Cron('0 */10 * * * *')
  async run(): Promise<void> {
    if (process.env.WORKER !== 'true') return;
    if (this.config.get<string>('KINESCOPE_AUTO_COPY') !== 'true' || !this.kinescope.isConfigured()) return;
    if (!(await this.redis.setIfAbsent(RUN_LOCK_KEY, '1', RUN_LOCK_SECONDS))) return;
    try {
      await this.markFinishedCopies();
      await this.copyPending();
    } catch (e) {
      this.logger.error(`Auto-copy run failed: ${(e as Error).message}`);
    } finally {
      await this.redis.del(RUN_LOCK_KEY);
    }
  }

  private async markFinishedCopies() {
    for (const m of await this.copies.unready(READY_CHECKS_PER_RUN)) {
      try {
        const video = await this.kinescope.getVideo(m.kinescopeVideoId!);
        if (video.status === 'done') await this.copies.markReady(m.kinescopeVideoId!);
        else if (FAILED_COPY_STATUSES.has(video.status)) {
          // Discard it so the copy step below makes it again, unless it keeps failing
          await this.copies.discardFailedCopy(m.id, m.kinescopeVideoId!);
          const client = this.redis.getClient();
          const failures = await client.incr(errorsKey(m.id)).catch(() => 1);
          await client.expire(errorsKey(m.id), 7 * 24 * 3600).catch(() => undefined);
          if (failures >= MAX_IMPORT_FAILURES) {
            this.logger.warn(`Kinescope import of movie ${m.id} failed ${failures} times, skipping for 24h`);
            await this.redis.set(failedKey(m.id), `Kinescope import ${video.status} ${failures}x`, FAILED_SKIP_SECONDS);
          }
        }
      } catch (e) {
        this.logger.warn(`Status check of Kinescope copy ${m.kinescopeVideoId} failed: ${(e as Error).message}`);
      }
    }
  }

  private async copyPending() {
    let sent = 0;
    for (const movie of await this.copies.pending(100)) {
      if (sent >= COPIES_PER_RUN) break;
      if (await this.redis.exists(failedKey(movie.id))) continue;
      try {
        const result = await this.copies.copyMovie(movie.id);
        if (result.created) sent++;
      } catch (e) {
        if (e instanceof BunnyNotReadyError) continue; // retried next run
        this.logger.warn(`Auto-copy of movie ${movie.id} failed, skipping for 24h: ${(e as Error).message}`);
        await this.redis.set(failedKey(movie.id), (e as Error).message.slice(0, 200), FAILED_SKIP_SECONDS);
      }
    }
    if (sent) this.logger.log(`Auto-copy sent ${sent} title(s) to Kinescope`);
  }
}
