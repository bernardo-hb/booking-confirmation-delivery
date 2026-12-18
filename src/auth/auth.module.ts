import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { ApiKeyGuard, JwtAuthGuard } from './auth.guards';
import { AuthService } from './auth.service';

@Module({
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [AuthService, ApiKeyGuard, JwtAuthGuard],
  exports: [AuthService, ApiKeyGuard, JwtAuthGuard],
})
export class AuthModule {}
