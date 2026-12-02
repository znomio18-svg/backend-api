import { Body, Controller, ForbiddenException, Headers, HttpCode, Logger, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import * as crypto from 'crypto';
import { KinescopeService } from './kinescope.service';
import { KinescopeCopyService } from './kinescope-copy.service';

/** What Kinescope POSTs before it issues a DRM licence. */
interface KinescopeDrmAuthRequest {
  /** Video UUID (event id for live). */
  id?: string;
  /** Viewer IPv4, masked to /24. */
  ip?: string;
  type?: 'vod' | 'live';
  /** The `drmauthtoken` from the embed URL, unchanged; '' when absent. */
  token?: string;
  user_agent?: string;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Kinescope DRM authorization backend.
 *
 * With encryption on in the Kinescope project, every licence request is
 * first checked here: Kinescope POSTs `{ id, token, ... }`, and only the HTTP
 * status counts: 200 allows playback, 403 denies it, and the body is ignored.
 * Register this URL with `PUT https://api.kinescope.io/v1/drm/auth/{project}`
 * and `strict: true`, so that anything except 200 (including a timeout) denies.
 *
 * The body is a plain object rather than a DTO on purpose: the global
 * ValidationPipe (forbidNonWhitelisted) would 400 any field Kinescope adds later.
 */
@ApiExcludeController()
@Controller('kinescope')
export class KinescopeDrmController {
  private readonly logger = new Logger(KinescopeDrmController.name);

  constructor(
    private readonly kinescope: KinescopeService,
    private readonly copies: KinescopeCopyService,
  ) {}

  /** Kinescope signs its calls only with the Basic credentials we registered. */
  private checkBasicAuth(authorization: string | undefined, what: string) {
    const creds = this.kinescope.drmAuthCredentials();
    if (!creds) return;
    const expected = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
    if (!authorization || !safeEqual(authorization, expected)) {
      this.logger.warn(`${what} call with missing or wrong Basic credentials`);
      throw new ForbiddenException();
    }
  }

  /**
   * Kinescope webhook (`media.update.status`). When a copy finishes
   * processing, the web switches to it. Registered with the same Basic
   * credentials as the DRM auth backend. The payload is only a hint: a
   * replay can at most mark an already-done video ready.
   */
  @Post('webhook')
  @HttpCode(200)
  async webhook(
    @Body() body: { event?: string; data?: { id?: string; status?: string } },
    @Headers('authorization') authorization?: string,
  ) {
    this.checkBasicAuth(authorization, 'Webhook');
    const id = body?.data?.id;
    if (body?.event === 'media.update.status' && body.data?.status === 'done' && typeof id === 'string') {
      await this.copies.markReady(id);
    }
    return { ok: true };
  }

  @Post('drm-auth')
  @HttpCode(200)
  authorize(@Body() body: KinescopeDrmAuthRequest, @Headers('authorization') authorization?: string) {
    this.checkBasicAuth(authorization, 'DRM auth');

    const videoId = typeof body?.id === 'string' ? body.id : '';
    const token = typeof body?.token === 'string' ? body.token : '';
    if (!this.kinescope.verifyDrmToken(token, videoId)) {
      this.logger.warn(`DRM licence denied for video ${videoId || '?'} (${token ? 'bad or expired token' : 'no token'})`);
      throw new ForbiddenException();
    }
    return { ok: true };
  }
}
