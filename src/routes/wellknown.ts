import { Hono } from 'hono';
import {
  WIRE_PROTOCOL_VERSION,
  AUTH_METHOD_DID_CHALLENGE,
  CHANGE_TRANSPORT_SSE,
  DELEGATION_FORMAT_UCAN,
} from '@haverstack/wire-types';
import type { DiscoveryResponse } from '@haverstack/wire-types';
import type { AppEnv } from '../types.js';
import { knownParams } from '../middleware/params.js';
import type { StackContext } from '../stack.js';
import type { Config } from '../config.js';

export function wellknownRoutes(ctx: StackContext, config: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/stack', knownParams(), (c) => {
    const body: DiscoveryResponse = {
      version: WIRE_PROTOCOL_VERSION,
      ownerEntityId: ctx.stack.ownerEntityId,
      // The server's own request-size ceilings are authoritative here,
      // overriding the adapter's `null` — nothing at the storage layer
      // imposes a limit, but this server enforces both. See
      // docs/spec/wire-format.md § Discovery.
      capabilities: {
        ...ctx.stack.capabilities,
        limits: {
          attachmentBytes: config.maxAttachmentBytes,
          contentBytes: config.maxContentBytes,
        },
      },
      // The DID challenge-response handshake is always implemented by this
      // server, so it's always advertised — a client holding a DID
      // credential learns at open() that there's a handshake to perform,
      // rather than discovering it as a 404 partway through one.
      auth: { methods: [AUTH_METHOD_DID_CHALLENGE], delegations: [DELEGATION_FORMAT_UCAN] },
      // Top-level rather than inside `capabilities`, which carries only
      // what the `...ctx.stack.capabilities` spread brings. An object rather
      // than a boolean for the same reason `auth` is: the surface grows
      // entries — another transport, batched frames — not more booleans.
      //
      // Both flags are literals with no override: GET /changes does resume
      // and does honor `?include=record`, and a client acts on this answer
      // without asking again. An override could only ever make discovery
      // lie about the route beside it.
      changes: {
        transports: [CHANGE_TRANSPORT_SSE],
        resume: true,
        records: true,
      },
      // POST /installs is always served, so, like `changes`, always advertised.
      installs: { requests: true },
      // GET /blobs and GET /head are always served (see createApp()), so,
      // like `installs`, always advertised. Together they let the owner copy
      // the stack out. See docs/spec/portability.md § Copying a stack.
      blobs: { list: true },
      head: { read: true },
    };
    return c.json(body);
  });

  return app;
}
