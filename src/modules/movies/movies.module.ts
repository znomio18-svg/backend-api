import { Module } from '@nestjs/common';
import { MoviesController } from './movies.controller';
import { MoviesService } from './movies.service';
import { BunnyService } from './bunny.service';
import { KinescopeService } from './kinescope.service';
import { PlaybackService } from './playback.service';
import { KinescopeDrmController } from './kinescope-drm.controller';
import { KinescopeCopyService } from './kinescope-copy.service';
import { KinescopeCopyScheduler } from './kinescope-copy.scheduler';
import { AdminSettingsService } from '../admin/admin-settings.service';

@Module({
  controllers: [MoviesController, KinescopeDrmController],
  providers: [
    MoviesService,
    BunnyService,
    KinescopeService,
    PlaybackService,
    KinescopeCopyService,
    KinescopeCopyScheduler,
    AdminSettingsService,
  ],
  exports: [MoviesService, BunnyService, KinescopeService, PlaybackService, KinescopeCopyService],
})
export class MoviesModule {}
