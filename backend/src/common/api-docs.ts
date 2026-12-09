import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

/** Spec Endurecimento E1.2: o contrato não é publicado em produção. Devolve se registrou. */
export function setupApiDocs(app: INestApplication, nodeEnv = process.env.NODE_ENV): boolean {
  if (nodeEnv === 'production') return false;
  const document = SwaggerModule.createDocument(app, new DocumentBuilder()
    .setTitle('GestãoNF API').setVersion('0.1.0').setOpenAPIVersion('3.1.0')
    .addBearerAuth().addCookieAuth('access_token').build());
  SwaggerModule.setup('docs', app, document, { jsonDocumentUrl: 'docs-json' });
  return true;
}
