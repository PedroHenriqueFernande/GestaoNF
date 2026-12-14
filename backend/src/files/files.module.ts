import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { FilesController } from './files.controller.js';
import { FileCleanupService } from './file-cleanup.js';
import { FilesService } from './files.service.js';
import { R2StorageService } from './r2-storage.service.js';

@Module({ imports: [AuthModule], controllers: [FilesController], providers: [FilesService, FileCleanupService, R2StorageService], exports: [FilesService, FileCleanupService, R2StorageService] })
export class FilesModule {}
