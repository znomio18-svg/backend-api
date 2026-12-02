import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import axios from 'axios';

const API_BASE = 'https://api.kinescope.io/v1';
const UPLOADER_VIDEO_URL = 'https://uploader.kinescope.io/v2/video';
const EMBED_BASE = 'https://kinescope.io/embed';

/** Thrown when KINESCOPE_API_TOKEN / KINESCOPE_PARENT_ID are not set. */
export class KinescopeNotConfiguredError extends Error {}

/** The fields of a Kinescope video object we read. */
export interface KinescopeVideo {
  id: string;
  title: string;
  /** pending | uploading | pre-processing | processing | aborted | done | error | suspended */
  status: string;
  progress?: number;
  /** Seconds, as a float. */
  duration?: number;
}

export interface KinescopeSubtitle {
  id: string;
  language: string;
  description: string;
  url: string;
}

interface DrmTokenPayload {
  /** Kinescope video id the token is good for. */
  v: string;
  /** Expiry, unix seconds. */
  e: number;
}

/**
 * Kinescope (kinescope.io): the web's DRM copy of a title.
 *
 * Every title keeps its Bunny video for the mobile app's native player. The
 * web plays a second copy here, in a project with encryption (Widevine /
 * FairPlay) on. Copies are made by URL import: Kinescope pulls the Bunny
 * original itself, so nothing passes through this API.
 *
 * Before Kinescope issues a licence it asks our authorization backend
 * (`POST /api/kinescope/drm-auth`), passing on the `drmauthtoken` from the
 * embed URL. That token is an HMAC we mint per video with an expiry, so a
 * copied embed link stops playing once it runs out.
 */
@Injectable()
export class KinescopeService {
  private readonly logger = new Logger(KinescopeService.name);

  constructor(private readonly config: ConfigService) {}

  private get apiToken(): string {
    return this.config.get<string>('KINESCOPE_API_TOKEN') || '';
  }

  /** Project/folder (in the encrypted project) copies are imported into. */
  private get parentId(): string {
    return this.config.get<string>('KINESCOPE_PARENT_ID') || '';
  }

  private get drmSecret(): string {
    return this.config.get<string>('KINESCOPE_DRM_TOKEN_SECRET') || '';
  }

  isConfigured(): boolean {
    return !!this.apiToken && !!this.parentId;
  }

  private headers() {
    if (!this.apiToken) {
      throw new KinescopeNotConfiguredError('KINESCOPE_API_TOKEN is not configured');
    }
    return { Authorization: `Bearer ${this.apiToken}` };
  }

  // ---------------------------------------------------------------------------
  // Import / status / delete
  // ---------------------------------------------------------------------------

  /**
   * Create a video that Kinescope downloads from `sourceUrl` itself. Returns
   * the new video id at once; processing continues on Kinescope's side.
   * Retries are not idempotent on Kinescope, so callers must not re-send
   * after a timeout without checking first.
   */
  async importFromUrl(sourceUrl: string, title: string, asciiTitle: string): Promise<string> {
    if (!this.isConfigured()) {
      throw new KinescopeNotConfiguredError('KINESCOPE_API_TOKEN / KINESCOPE_PARENT_ID is not configured');
    }
    const { data } = await axios.post<{ data: { id: string } }>(UPLOADER_VIDEO_URL, null, {
      headers: {
        ...this.headers(),
        'X-Parent-ID': this.parentId,
        // HTTP headers can't carry Cyrillic, so import under an ASCII name
        // and set the real title over JSON right after.
        'X-Video-Title': asciiTitle,
        'X-Video-URL': sourceUrl,
      },
      timeout: 30000,
    });
    const videoId = data.data.id;
    this.logger.log(`Kinescope import started: video ${videoId}`);

    await axios
      .patch(`${API_BASE}/videos/${encodeURIComponent(videoId)}`, { title }, { headers: this.headers(), timeout: 10000 })
      .catch((e) => this.logger.warn(`Could not set title of Kinescope video ${videoId}: ${e.message}`));
    return videoId;
  }

  async getVideo(videoId: string): Promise<KinescopeVideo> {
    const { data } = await axios.get<{ data: KinescopeVideo }>(
      `${API_BASE}/videos/${encodeURIComponent(videoId)}`,
      { headers: this.headers(), timeout: 10000 },
    );
    return data.data;
  }

  async deleteVideo(videoId: string): Promise<void> {
    try {
      await axios.delete(`${API_BASE}/videos/${encodeURIComponent(videoId)}`, {
        headers: this.headers(),
        timeout: 10000,
      });
      this.logger.log(`Deleted Kinescope video ${videoId}`);
    } catch (error) {
      this.logger.warn(`Failed to delete Kinescope video ${videoId}: ${(error as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Playback + DRM authorization
  // ---------------------------------------------------------------------------

  /**
   * Iframe player URL. When KINESCOPE_DRM_TOKEN_SECRET is set it carries a
   * `drmauthtoken` that our DRM auth endpoint accepts until it expires.
   */
  getEmbedUrl(videoId: string, expiresInSeconds: number): string {
    const url = `${EMBED_BASE}/${encodeURIComponent(videoId)}`;
    if (!this.drmSecret) return url;
    const token = this.signDrmToken(videoId, expiresInSeconds);
    return `${url}?drmauthtoken=${encodeURIComponent(token)}`;
  }

  private hmac(payload: string): string {
    return crypto.createHmac('sha256', this.drmSecret).update(payload).digest('base64url');
  }

  signDrmToken(videoId: string, expiresInSeconds: number): string {
    const payload: DrmTokenPayload = { v: videoId, e: Math.floor(Date.now() / 1000) + expiresInSeconds };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.hmac(body)}`;
  }

  /** True only for a token we signed, for this video, that has not expired. */
  verifyDrmToken(token: string, videoId: string): boolean {
    if (!this.drmSecret || !token || !videoId) return false;
    const [body, sig] = token.split('.');
    if (!body || !sig) return false;

    const expected = Buffer.from(this.hmac(body));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;

    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as DrmTokenPayload;
      return payload.v === videoId && typeof payload.e === 'number' && payload.e > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }

  /**
   * HTTP Basic credentials Kinescope sends to our DRM auth endpoint, when
   * they were registered with `PUT /v1/drm/auth/{project}`. Null = not set.
   */
  drmAuthCredentials(): { username: string; password: string } | null {
    const username = this.config.get<string>('KINESCOPE_DRM_AUTH_USER') || '';
    const password = this.config.get<string>('KINESCOPE_DRM_AUTH_PASSWORD') || '';
    return username ? { username, password } : null;
  }

  // ---------------------------------------------------------------------------
  // Subtitles
  // ---------------------------------------------------------------------------

  async listSubtitles(videoId: string): Promise<KinescopeSubtitle[]> {
    const { data } = await axios.get<{ data: KinescopeSubtitle[] | null }>(
      `${API_BASE}/videos/${encodeURIComponent(videoId)}/subtitles`,
      { headers: this.headers(), timeout: 10000 },
    );
    return (data.data ?? []).map((s) => ({
      id: s.id,
      language: s.language,
      description: s.description || s.language,
      url: s.url,
    }));
  }

  /** Add one track, replacing any existing track in the same language. */
  async uploadSubtitle(videoId: string, language: string, label: string, vtt: string): Promise<void> {
    await this.deleteSubtitle(videoId, language);

    const form = new FormData();
    form.append('language', language);
    form.append('description', label);
    form.append('file', new Blob([vtt], { type: 'text/vtt' }), `${language}.vtt`);
    await axios.post(`${API_BASE}/videos/${encodeURIComponent(videoId)}/subtitles`, form, {
      headers: this.headers(),
      timeout: 20000,
      maxBodyLength: 20 * 1024 * 1024,
    });
    this.logger.log(`Uploaded ${language} subtitles for Kinescope video ${videoId}`);
  }

  async deleteSubtitle(videoId: string, language: string): Promise<void> {
    const matches = (await this.listSubtitles(videoId)).filter((s) => s.language === language);
    for (const s of matches) {
      await axios.delete(
        `${API_BASE}/videos/${encodeURIComponent(videoId)}/subtitles/${encodeURIComponent(s.id)}`,
        { headers: this.headers(), timeout: 10000 },
      );
    }
  }
}
