import { Injectable } from '@nestjs/common';
import { BunnyService } from './bunny.service';
import { KinescopeService } from './kinescope.service';

export interface PlaybackUrls {
  /**
   * Bunny iframe player. The mobile app opens this in its WebView, so it
   * stays Bunny (no DRM) whatever the web plays.
   */
  streamUrl: string;
  /**
   * Iframe player for the web: the Kinescope DRM copy once it has finished
   * processing, otherwise the same Bunny iframe as streamUrl.
   */
  embedUrl: string;
  /** True when embedUrl is the DRM-protected Kinescope copy. */
  drm: boolean;
}

/**
 * The one place that turns a title into player URLs, for both the stream
 * endpoint and watch links.
 *
 * The app reads `streamUrl` and the web reads `embedUrl`, so the web can play
 * the DRM copy while installed apps keep the Bunny player unchanged.
 */
@Injectable()
export class PlaybackService {
  constructor(
    private readonly bunny: BunnyService,
    private readonly kinescope: KinescopeService,
  ) {}

  forVideo(
    video: { videoId: string; kinescopeVideoId?: string | null; kinescopeReady?: boolean },
    ttlSeconds: number,
  ): PlaybackUrls {
    const bunnyEmbed = this.bunny.getEmbedUrl(video.videoId);
    // A copy still processing on Kinescope would show a "processing" screen
    const drm = !!video.kinescopeVideoId && !!video.kinescopeReady;
    return {
      streamUrl: bunnyEmbed,
      embedUrl: drm ? this.kinescope.getEmbedUrl(video.kinescopeVideoId!, ttlSeconds) : bunnyEmbed,
      drm,
    };
  }
}
