import {
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { KinescopeCopyService } from '../movies/kinescope-copy.service';
import { AdminAuditInterceptor, Audit } from './admin-audit.interceptor';

/**
 * Admin: copy titles to Kinescope for DRM playback on the web. One movie per
 * request keeps each call well under the 30s request timeout; the admin UI
 * walks a batch from `pending` one movie at a time.
 */
@ApiTags('Admin - Kinescope')
@Controller('admin/kinescope')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.ADMIN)
@ApiBearerAuth()
@UseInterceptors(AdminAuditInterceptor)
export class KinescopeAdminController {
  constructor(private readonly copies: KinescopeCopyService) {}

  @Get('summary')
  @ApiOperation({ summary: 'How many titles have a Kinescope copy' })
  summary() {
    return this.copies.summary();
  }

  @Get('pending')
  @ApiOperation({ summary: 'Titles without a Kinescope copy, most watched first' })
  pending(@Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number) {
    return this.copies.pending(limit);
  }

  @Post('copy/:movieId')
  @Audit({
    action: 'movie.kinescope_copy',
    entityType: 'movie',
    idParam: 'movieId',
    details: (_req, result) => ({
      kinescopeVideoId: result?.kinescopeVideoId,
      created: result?.created,
      subtitlesCopied: result?.subtitlesCopied,
    }),
  })
  @ApiOperation({ summary: 'Copy one title to Kinescope (or re-sync its subtitles)' })
  copy(@Param('movieId') movieId: string) {
    return this.copies.copyMovie(movieId);
  }

  @Get('copy/:movieId')
  @ApiOperation({ summary: 'Processing status of a title’s Kinescope copy' })
  status(@Param('movieId') movieId: string) {
    return this.copies.copyStatus(movieId);
  }
}
