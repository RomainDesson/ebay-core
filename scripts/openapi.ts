// `npm run openapi`: writes the REST contract generated from the zod schemas.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildOpenApiDocument } from '../src/http/openapi/index';

const target = path.join(__dirname, '..', 'src', 'http', 'openapi.json');
writeFileSync(target, `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`);
