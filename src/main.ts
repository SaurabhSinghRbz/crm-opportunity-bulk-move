import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ApiModule } from './app.module.js';
import { config } from './config.js';

const app = await NestFactory.create<NestFastifyApplication>(ApiModule, new FastifyAdapter(), { logger: ['error', 'warn'] });
app.enableShutdownHooks();
// docs/openapi.yaml is the single API contract; Swagger UI serves it at /docs (raw spec at /docs/yaml).
const docs = fileURLToPath(new URL('../../docs/', import.meta.url));
app.register(swagger, { mode: 'static', specification: { path: `${docs}openapi.yaml`, baseDir: docs } });
app.register(swaggerUi, { routePrefix: '/docs' });
await app.listen(config.port, '0.0.0.0');
console.log(`api listening on ${new URL(await app.getUrl()).port}`);
