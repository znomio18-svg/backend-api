import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import axios from 'axios';

/** The fields of a Bunny Stream video object we read. */
export interface BunnyVideo {
  guid: string;
  title: string;
  /** 0 created, 1 uploaded, 2 processing, 3 transcoding, 4 finished, 5 error, 6 upload failed, 7+ finished variants */
  status: number;
  hasOriginal?: boolean;
  hasMP4Fallback?: boolean;
  /** e.g. "360p,480p,720p,1080p" */
  availableResolutions?: string;
  captions?: { srclang?: string; label?: string }[];
}

/** Thrown when the movie library's Stream API key (BUNNY_STREAM_API_KEY) is missing. */
export class StreamApiKeyMissingError extends Error {}

@Injectable()
export class BunnyService {
  private readonly logger = new Logger(BunnyService.name);

  // Movie library (protected)
  private readonly libraryId: string;
  private readonly apiKey: string;
  private readonly cdnHostname: string;

  // Trailer library (public)
  private readonly trailerLibraryId: string;
  private readonly trailerCdnHostname: string;

  // Storage zone (images)
  private readonly storageApiKey: string;
  private readonly storageZoneName: string;
  private readonly storageCdnUrl: string;
  private readonly storageHostname: string;

  constructor(private configService: ConfigService) {
    this.libraryId = this.configService.get<string>('BUNNY_LIBRARY_ID') || '';
    this.apiKey = this.configService.get<string>('BUNNY_API_KEY') || '';
    this.cdnHostname =
      this.configService.get<string>('BUNNY_CDN_HOSTNAME') || '';
    this.trailerLibraryId =
      this.configService.get<string>('BUNNY_TRAILER_LIBRARY_ID') || '';
    this.trailerCdnHostname =
      this.configService.get<string>('BUNNY_TRAILER_CDN_HOSTNAME') || '';

    // Storage zone config
    this.storageApiKey =
      this.configService.get<string>('BUNNY_STORAGE_API_KEY') || '';
    this.storageZoneName =
      this.configService.get<string>('BUNNY_STORAGE_ZONE_NAME') || '';
    this.storageCdnUrl =
      this.configService.get<string>('BUNNY_STORAGE_CDN_URL') || '';
    this.storageHostname =
      this.configService.get<string>('BUNNY_STORAGE_HOSTNAME') || 'storage.bunnycdn.com';
  }

  getStreamUrl(videoId: string): string {
    return `https://${this.cdnHostname}/${videoId}/playlist.m3u8`;
  }

  getThumbnailUrl(videoId: string): string {
    return `https://${this.cdnHostname}/${videoId}/thumbnail.jpg`;
  }

  getPreviewUrl(videoId: string): string {
    return `https://${this.cdnHostname}/${videoId}/preview.webp`;
  }

  generateSignedUrl(videoId: string, expiresInSeconds: number = 3600): string {
    return this.generateSignedFileUrl(videoId, 'playlist.m3u8', expiresInSeconds);
  }

  /**
   * Signed URL for any file under the video's directory (e.g. "captions/mn.vtt").
   * Same directory token as the stream, so it is valid for all sub-resources.
   */
  generateSignedFileUrl(videoId: string, file: string, expiresInSeconds: number = 3600): string {
    const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
    // Sign the directory so token covers all sub-resources (quality playlists, .ts segments)
    const signaturePath = `/${videoId}/`;

    // Bunny CDN advanced token auth: hash includes sorted query params (excluding token & expires)
    // See: https://github.com/BunnyWay/BunnyCDN.TokenAuthentication/blob/master/nodejs/token.js
    const parameterData = `token_path=${signaturePath}`;
    const hashableBase = this.apiKey + signaturePath + expires.toString() + parameterData;
    const token = crypto
      .createHash('sha256')
      .update(hashableBase)
      .digest('base64')
      .replace(/\n/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');

    // Path-based token format: /bcdn_token=.../{path}
    // HLS sub-resources (quality playlists, .ts segments) automatically inherit auth
    // because the token prefix is preserved in relative URL resolution.
    const encodedTokenPath = encodeURIComponent(signaturePath);
    return `https://${this.cdnHostname}/bcdn_token=${token}&token_path=${encodedTokenPath}&expires=${expires}/${videoId}/${file}`;
  }

  /** Movie (protected) Stream library id. */
  getLibraryId(): string {
    return this.libraryId;
  }

  // ---------------------------------------------------------------------------
  // Movie library Stream API (BUNNY_STREAM_API_KEY): read by the Kinescope copy
  // ---------------------------------------------------------------------------

  private streamHeaders() {
    const key = this.configService.get<string>('BUNNY_STREAM_API_KEY') || '';
    if (!key || !this.libraryId) {
      throw new StreamApiKeyMissingError('BUNNY_STREAM_API_KEY is not configured');
    }
    return { AccessKey: key, accept: 'application/json' };
  }

  async getVideo(videoId: string): Promise<BunnyVideo> {
    const { data } = await axios.get<BunnyVideo>(
      `https://video.bunnycdn.com/library/${this.libraryId}/videos/${encodeURIComponent(videoId)}`,
      { headers: this.streamHeaders(), timeout: 15000 },
    );
    return data;
  }

  /** Caption tracks of a movie-library video (from the video object). */
  async listCaptions(videoId: string): Promise<{ srclang: string; label: string }[]> {
    const video = await this.getVideo(videoId);
    return (video.captions ?? [])
      .filter((c) => c?.srclang)
      .map((c) => ({ srclang: String(c.srclang), label: c.label ? String(c.label) : String(c.srclang) }));
  }

  /** WebVTT text of one caption track of a movie-library video. */
  async getCaptionText(videoId: string, srclang: string): Promise<string> {
    const { data } = await axios.get<string>(
      this.generateSignedFileUrl(videoId, `captions/${srclang}.vtt`, 600),
      { responseType: 'text', timeout: 15000 },
    );
    return data;
  }

  /**
   * A signed, downloadable file of a movie-library video, for another host
   * (Kinescope) to import: the largest MP4 fallback rendition, otherwise the
   * uploaded original. Null when neither exists.
   *
   * MP4 first: this library's CDN refuses `original` to requests without a
   * Referer (Kinescope's importer sends none) while serving the MP4s, and the
   * MP4 is about half the size, so the copy costs half the Bunny traffic.
   */
  getCopySourceUrl(video: BunnyVideo, expiresInSeconds: number): string | null {
    let file: string | null = null;
    if (video.hasMP4Fallback) {
      const heights = (video.availableResolutions || '')
        .split(',')
        .map((r) => parseInt(r, 10))
        .filter((h) => h > 0);
      if (heights.length) file = `play_${Math.max(...heights)}p.mp4`;
    }
    if (!file && video.hasOriginal) file = 'original';
    if (!file) return null;
    return this.generateSignedFileUrl(video.guid, file, expiresInSeconds);
  }

  getEmbedUrl(videoId: string): string {
    return `https://iframe.mediadelivery.net/embed/${this.libraryId}/${videoId}`;
  }

  getDirectPlayUrl(videoId: string): string {
    return `https://iframe.mediadelivery.net/play/${this.libraryId}/${videoId}`;
  }

  // Trailer library methods (public, no signing required)
  getTrailerStreamUrl(videoId: string): string {
    return `https://${this.trailerCdnHostname}/${videoId}/playlist.m3u8`;
  }

  getTrailerEmbedUrl(videoId: string): string {
    return `https://iframe.mediadelivery.net/embed/${this.trailerLibraryId}/${videoId}`;
  }

  getTrailerDirectPlayUrl(videoId: string): string {
    return `https://iframe.mediadelivery.net/play/${this.trailerLibraryId}/${videoId}`;
  }

  // Storage zone methods (for images)
  async uploadFile(
    buffer: Buffer,
    filename: string,
    path: string = 'images',
  ): Promise<string> {
    const url = `https://${this.storageHostname}/${this.storageZoneName}/${path}/${filename}`;

    await axios.put(url, buffer, {
      headers: {
        AccessKey: this.storageApiKey,
        'Content-Type': 'application/octet-stream',
      },
    });

    this.logger.log(`Uploaded file to Bunny Storage: ${path}/${filename}`);
    return `${this.storageCdnUrl}/${path}/${filename}`;
  }

  /**
   * Resolve a stored image URL to a full CDN URL.
   * Handles relative paths from old /uploads/ and new /images/ storage.
   */
  resolveImageUrl(url: string): string {
    if (!url) return url;
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    // Relative path like "/images/abc.png" or "/uploads/abc.png"
    if (this.storageCdnUrl) {
      return `${this.storageCdnUrl}${url}`;
    }
    return url;
  }

  async deleteFile(path: string): Promise<void> {
    const url = `https://${this.storageHostname}/${this.storageZoneName}/${path}`;

    try {
      await axios.delete(url, {
        headers: { AccessKey: this.storageApiKey },
      });
      this.logger.log(`Deleted file from Bunny Storage: ${path}`);
    } catch (error) {
      this.logger.warn(`Failed to delete file from Bunny Storage: ${path}`);
    }
  }
}
