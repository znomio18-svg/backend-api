-- A title keeps its Bunny video (videoId, played by the mobile app) and may
-- get a Kinescope copy in the DRM project (kinescopeVideoId), played by the web.

-- AlterTable
ALTER TABLE "movies" ADD COLUMN "kinescopeVideoId" TEXT,
ADD COLUMN "kinescopeReady" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "movies_kinescopeVideoId_idx" ON "movies"("kinescopeVideoId");
