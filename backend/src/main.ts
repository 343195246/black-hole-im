import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { CoreModule, FixtureConfig } from './core.js';
import { BinaryWsAdapter, GatewayModule } from './gateway.js';
import { HttpModule } from './http.js';
import { configureLocalApi, isDevelopmentCommand } from './local-config.js';

@Module({ imports: [CoreModule, HttpModule, GatewayModule] })
class AppModule {}

async function bootstrap() {
  const command = process.argv[2];
  if (command === '--db-init') {
    const { initializeDatabase } = await import('./migrations.js');
    await initializeDatabase();
    return;
  }
  if (isDevelopmentCommand(command) && !await configureLocalApi(command)) return;

  const adapter = new ExpressAdapter();
  adapter.set('case sensitive routing', true);
  adapter.set('strict routing', true);
  adapter.getInstance().disable('x-powered-by');
  const app = await NestFactory.create(AppModule, adapter, { bodyParser: false, abortOnError: false, logger: ['error', 'warn'] });
  try {
    const config = app.get(FixtureConfig);
    const server: Server = app.getHttpServer();
    server.headersTimeout = 5000;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/v1/') && req.path !== '/v1/ws') res.set('Cache-Control', 'no-store');
      next();
    });
    app.useWebSocketAdapter(new BinaryWsAdapter(app));
    app.enableShutdownHooks();
    await app.listen(config.port, config.host);
    console.log('Black Hole IM NestJS %s fixture server listening at %s', config.profile, await app.getUrl());
  } catch (error) {
    await app.close();
    throw error;
  }
}

bootstrap().catch(error => {
  console.error(error instanceof Error ? error.message : 'Backend startup failed.');
  process.exitCode = 1;
});
