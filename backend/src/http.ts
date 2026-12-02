import {
  All, ArgumentsHost, CallHandler, CanActivate, Catch, Controller, Delete, ExecutionContext, Get, Header, HttpCode,
  HttpException, Injectable, Module, NestInterceptor, Param, Patch, Post, Put, Redirect, Req, Res, SetMetadata, createParamDecorator,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import readRawBody from 'raw-body';
import { map } from 'rxjs';
import { Admin, AdminModule } from './admin.js';
import { Calls, CallsModule } from './calls.js';
import {
  ApiError, Database, FixtureConfig, Tokens, fail, invalid, newId, notImplemented, pageLimit, payloadLimit,
  sqlState, unauthorized, unavailable, type Principal,
} from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { boolean, bytes, fields, integer, optional, requestBody, string } from './input.js';
import { Media, MediaModule } from './media.js';
import { MlsRelay, MlsRelayModule, commitInput, mlsMessageInput } from './mls-relay.js';
import { Groups, GroupsModule } from './groups.js';
import { Messages, MessagesModule, sendInput } from './messages.js';
import { NodeAccounts } from './node-accounts.js';
import { NodeRooms } from './node-rooms.js';
import { packageInput, packageTargets } from './key-packages.js';
import { PushModule, PushRegistration } from './push.js';
import { Reports, ReportsModule } from './reports.js';
import { ServiceConfigAdmin, ServiceConfigModule, serviceKind } from './service-config.js';
import { Social, SocialModule } from './social.js';
import { Sync, SyncModule } from './sync.js';

type Access = 'active' | 'pending';
type FixtureRequest = Request & { principal?: Principal };
const accessKey = Symbol('access');
const Access = (mode: Access) => SetMetadata(accessKey, mode);
const User = createParamDecorator((_data, context) => context.switchToHttp().getRequest<FixtureRequest>().principal);
const QueryParams = createParamDecorator((_data, context) => {
  const target = context.switchToHttp().getRequest<Request>().originalUrl;
  const index = target.indexOf('?');
  return new URLSearchParams(index === -1 ? '' : target.slice(index + 1));
});
const Path = createParamDecorator((_data, context) => {
  const req = context.switchToHttp().getRequest<Request>();
  return req.path.split('/').map(decodeURIComponent).join('/');
});

async function decodeJson<T>(req: Request, decode: (value: unknown) => T, limit = payloadLimit) {
  let raw: Buffer;
  try {
    raw = await readRawBody(req, { limit, length: req.headers['content-length'] });
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 413) {
      throw fail(413, 'PAYLOAD_TOO_LARGE', 'Payload too large.');
    }
    throw invalid();
  }
  return requestBody(raw, decode);
}

const JsonBody = createParamDecorator((decode: Parameters<typeof requestBody>[1], context) =>
  decodeJson(context.switchToHttp().getRequest<Request>(), decode));

// A single atomic MLS commit may include a multi-device group's full Welcome tree.
const MlsCommitBody = createParamDecorator((_data, context) =>
  decodeJson(context.switchToHttp().getRequest<Request>(), commitInput, 4 * 1024 * 1024));

@Injectable()
class SessionGuard implements CanActivate {
  constructor(private readonly identity: Identity, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext) {
    const access = this.reflector.getAllAndOverride<Access>(accessKey, [context.getHandler(), context.getClass()]);
    if (!access) return true;
    const req = context.switchToHttp().getRequest<FixtureRequest>();
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) throw unauthorized();
    req.principal = await this.identity.authenticate(auth.slice(7), access === 'active');
    return true;
  }
}

@Catch()
class ApiFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpException) {
      res.status(error.getStatus()).json(error.getResponse());
      return;
    }
    let api: ApiError;
    if (error instanceof ApiError) {
      api = error;
    } else {
      const code = sqlState(error);
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) console.error('Database request failed (SQLSTATE %s)', code);
      api = unavailable();
    }
    if (api.status === 429) res.set('Retry-After', String(api.retryAfter ?? 60));
    res.status(api.status).json({ error: { code: api.code, message: api.message, request_id: newId('req') } });
  }
}

@Injectable()
class ResponseEnvelope implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const { path } = context.switchToHttp().getRequest<Request>();
    if (!path.startsWith('/v1/')) return next.handle();
    return next.handle().pipe(map(data => ({ data })));
  }
}

const smsInput = fields({ phone_number: string, invite_code: optional(string) });
const registerInput = fields({ verification_id: string, verification_code: string, username: string, password: string });
const proof = optional(fields({ challenge_id: string, payload: bytes }));
const loginInput = fields({ username_or_phone: string, password: string, device_name: string, device_id: string, device_proof: proof });
const refreshInput = fields({ refresh_token: string, device_proof: proof });
const challengeInput = fields({ purpose: string, device_id: string });
const submitInput = fields({ public_identity: bytes, device_proof: proof });
const approveInput = fields({ verification_id: string, approval_proof: proof });
const recoveryEmailInput = fields({ email: string });
const recoveryBindingInput = fields({ verification_id: string, verification_code: string, device_proof: proof });
const recoveryCodeInput = fields({ device_proof: proof });
const passwordResetInput = fields({ username_or_phone: string });
const confirmResetInput = fields({ verification_id: string, verification_code: string, new_password: string });

@Controller('v1/auth')
class AuthController {
  constructor(private readonly identity: Identity) {}

  @Post('sms-verifications') @HttpCode(202)
  sms(@JsonBody(smsInput) req: ReturnType<typeof smsInput>) {
    return this.identity.sms(req.phone_number, req.invite_code);
  }

  @Post('register')
  register(@JsonBody(registerInput) req: ReturnType<typeof registerInput>) {
    return this.identity.register(req.verification_id, req.verification_code, req.username, req.password);
  }

  @Post('login') @HttpCode(200)
  login(@JsonBody(loginInput) req: ReturnType<typeof loginInput>) {
    return this.identity.login(req.username_or_phone, req.password, req.device_name, req.device_id, req.device_proof);
  }

  @Post('refresh') @HttpCode(200)
  refresh(@JsonBody(refreshInput) req: ReturnType<typeof refreshInput>) {
    return this.identity.refresh(req.refresh_token, req.device_proof);
  }

  @Post('device-challenges')
  challenge(@JsonBody(challengeInput) req: ReturnType<typeof challengeInput>) {
    return this.identity.challenge(req.purpose, req.device_id);
  }

  @Post('logout') @HttpCode(204) @Access('pending')
  logout(@User() p: Principal) {
    return this.identity.logout(p);
  }

  @Post('recovery-email/verifications') @HttpCode(202) @Access('active')
  recoveryEmail(@User() p: Principal, @JsonBody(recoveryEmailInput) req: ReturnType<typeof recoveryEmailInput>) {
    return this.identity.requestRecoveryEmail(p, req.email);
  }

  @Put('recovery-email') @HttpCode(204) @Access('active')
  bindRecoveryEmail(@User() p: Principal, @JsonBody(recoveryBindingInput) req: ReturnType<typeof recoveryBindingInput>) {
    return this.identity.bindRecoveryEmail(p, req.verification_id, req.verification_code, req.device_proof);
  }

  @Post('recovery-codes') @Access('active')
  recoveryCode(@User() p: Principal, @JsonBody(recoveryCodeInput) req: ReturnType<typeof recoveryCodeInput>) {
    return this.identity.issueRecoveryCode(p, req.device_proof);
  }

  @Post('password-resets') @HttpCode(202)
  passwordReset(@JsonBody(passwordResetInput) req: ReturnType<typeof passwordResetInput>) {
    return this.identity.requestPasswordReset(req.username_or_phone);
  }

  @Post('password-resets/confirm') @HttpCode(204)
  confirmPasswordReset(@JsonBody(confirmResetInput) req: ReturnType<typeof confirmResetInput>) {
    return this.identity.confirmPasswordReset(req.verification_id, req.verification_code, req.new_password);
  }
}

const pushInput = fields({ platform: string, provider: string, token: string });

const reportInput = fields({ target_type: string, target_id: string, reason: string, evidence_text: optional(string), consent: optional(boolean) });

@Controller('v1/reports')
@Access('active')
class ReportsController {
  constructor(private readonly reports: Reports) {}

  @Post()
  create(@User() p: Principal, @JsonBody(reportInput) req: ReturnType<typeof reportInput>) {
    return this.reports.create(p, req);
  }

  @Get(':id')
  status(@User() p: Principal, @Param('id') id: string) {
    return this.reports.status(p, id);
  }
}

@Controller('v1/devices/me/push-registration')
@Access('active')
class PushRegistrationController {
  constructor(private readonly push: PushRegistration) {}

  @Put()
  register(@User() p: Principal, @JsonBody(pushInput) req: ReturnType<typeof pushInput>) {
    return this.push.register(p, req);
  }

  @Delete() @HttpCode(204)
  remove(@User() p: Principal) {
    return this.push.remove(p);
  }
}

@Controller('v1/devices')
@Access('active')
class DeviceController {
  constructor(private readonly identity: Identity, private readonly tokens: Tokens) {}

  @Get()
  async devices(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.identity.devices(p, after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'device_id');
  }

  @Get(':id/verification') @Access('pending')
  verification(@User() p: Principal, @Param('id') id: string) {
    return this.identity.verification(p, id);
  }

  @Put(':id/verification') @Access('pending')
  async submit(@User() p: Principal, @Param('id') id: string, @Req() req: Request) {
    this.identity.assertCurrentDevice(p, id);
    const data = await decodeJson(req, submitInput);
    return this.identity.submitDevice(p, data.public_identity, data.device_proof);
  }

  @Post(':id/verify') @HttpCode(200)
  approve(@User() p: Principal, @Param('id') id: string, @JsonBody(approveInput) req: ReturnType<typeof approveInput>) {
    return this.identity.approveDevice(p, id, req.verification_id, req.approval_proof);
  }

  @Delete(':id') @HttpCode(204)
  revoke(@User() p: Principal, @Param('id') id: string) {
    return this.identity.revokeDevice(p, id);
  }
}

const friendInput = fields({ target_user_id: string, note: string });
const decisionInput = fields({ decision: string });
const profileInput = fields({ display_name: optional(string), bio: optional(string), avatar_png: optional(string) });

@Controller('v1')
@Access('active')
class SocialController {
  constructor(private readonly social: Social, private readonly tokens: Tokens) {}

  @Get('users/search')
  async search(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.social.search(p, query.get('q') ?? '', after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'user_id');
  }

  @Get('users/me')
  ownProfile(@User() p: Principal) {
    return this.social.profile(p);
  }

  @Patch('users/me')
  updateProfile(@User() p: Principal, @JsonBody(profileInput) patch: ReturnType<typeof profileInput>) {
    return this.social.updateProfile(p, patch);
  }

  @Get('users/:id/profile')
  userProfile(@User() p: Principal, @Param('id') user: string) {
    return this.social.profile(p, user);
  }

  @Get('contacts')
  async contacts(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.social.contacts(p, after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'user_id');
  }

  @Delete('contacts/:user_id') @HttpCode(204)
  removeContact(@User() p: Principal, @Param('user_id') user: string) {
    return this.social.removeContact(p, user);
  }

  @Post('friend-requests')
  async request(@User() p: Principal, @JsonBody(friendInput) req: ReturnType<typeof friendInput>, @Res({ passthrough: true }) res: Response) {
    const { created, value } = await this.social.request(p, req.target_user_id, req.note);
    res.status(created ? 201 : 200);
    return value;
  }

  @Get('friend-requests')
  async requests(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.social.requests(p, query.get('direction') ?? '', query.get('state') ?? '', after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'request_id');
  }

  @Post('friend-requests/:id/decision') @HttpCode(200)
  decide(@User() p: Principal, @Param('id') id: string, @JsonBody(decisionInput) req: ReturnType<typeof decisionInput>) {
    return this.social.decide(p, id, req.decision);
  }

  @Get('blocks')
  async blocks(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.social.blocks(p, after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'user_id');
  }

  @Put('blocks/:user_id') @HttpCode(204)
  block(@User() p: Principal, @Param('user_id') user: string) {
    return this.social.block(p, user);
  }

  @Delete('blocks/:user_id') @HttpCode(204)
  unblock(@User() p: Principal, @Param('user_id') user: string) {
    return this.social.unblock(p, user);
  }
}

const groupInput = fields({ name: string, description: string, type: optional(string), encryption_mode: optional(string), crypto_protocol: optional(string) });
const roomSettings = fields({ public_name: optional(string), full_history: optional(boolean), members_can_send: optional(boolean),
  slow_seconds: optional(integer), join_approval: optional(boolean), discussion_group_id: optional(string), avatar_png: optional(string) });
const topicInput = fields({ name: string });
const inviteLinkInput = fields({ hours: integer });
const pinMessageInput = fields({ message_id: string });
const editPostInput = fields({ content: string });
const memberInput = fields({ user_id: string });
const roleInput = fields({ role: string });
const transferInput = fields({ new_owner_user_id: string });

@Controller('v1')
@Access('active')
class GroupsController {
  constructor(private readonly groups: Groups, private readonly tokens: Tokens) {}

  @Post('groups')
  create(@User() p: Principal, @JsonBody(groupInput) req: ReturnType<typeof groupInput>) {
    return this.groups.create(p, req.name, req.description, req.encryption_mode, req.type, req.crypto_protocol);
  }

  @Get('room-directory')
  discover(@QueryParams() query: URLSearchParams) { return this.groups.discover(query.get('q') ?? ''); }

  @Post('groups/:id/join') @HttpCode(200)
  joinPublic(@User() p: Principal, @Param('id') id: string) { return this.groups.joinPublic(p, id); }

  @Post('groups/:id/links')
  link(@User() p: Principal, @Param('id') id: string, @JsonBody(inviteLinkInput) req: ReturnType<typeof inviteLinkInput>) {
    return this.groups.link(p, id, req.hours);
  }

  @Delete('groups/:id/links') @HttpCode(204)
  revokeLinks(@User() p: Principal, @Param('id') id: string) { return this.groups.revokeLinks(p, id); }

  @Get('room-links/:token')
  previewLink(@Param('token') token: string) { return this.groups.previewLink(token); }

  @Post('room-links/:token/join') @HttpCode(200)
  joinLink(@User() p: Principal, @Param('token') token: string) { return this.groups.joinLink(p, token); }

  @Patch('groups/:id/settings') @HttpCode(204)
  configure(@User() p: Principal, @Param('id') id: string, @JsonBody(roomSettings) req: ReturnType<typeof roomSettings>) {
    return this.groups.configure(p, id, req);
  }

  @Get('groups/:id/requests')
  requests(@User() p: Principal, @Param('id') id: string) { return this.groups.requests(p, id); }

  @Post('groups/:id/requests/:user/decision') @HttpCode(204)
  decideRequest(@User() p: Principal, @Param('id') id: string, @Param('user') user: string,
    @JsonBody(decisionInput) req: ReturnType<typeof decisionInput>) { return this.groups.decideRequest(p, id, user, req.decision); }

  @Get('groups/:id/topics')
  topics(@User() p: Principal, @Param('id') id: string) { return this.groups.topics(p, id); }

  @Post('groups/:id/topics')
  createTopic(@User() p: Principal, @Param('id') id: string, @JsonBody(topicInput) req: ReturnType<typeof topicInput>) {
    return this.groups.createTopic(p, id, req.name);
  }

  @Put('groups/:id/pin') @HttpCode(204)
  pinMessage(@User() p: Principal, @Param('id') id: string, @JsonBody(pinMessageInput) req: ReturnType<typeof pinMessageInput>) {
    return this.groups.pinMessage(p, id, req.message_id);
  }

  @Get('groups/:id')
  group(@User() p: Principal, @Param('id') id: string) {
    return this.groups.detail(p, id);
  }

  @Get('groups/:id/members')
  async members(@User() p: Principal, @Param('id') id: string, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    return this.tokens.list(query, path, p, await this.groups.members(p, id, after, limit + 1), limit, 'user_id');
  }

  @Post('groups/:id/members')
  async invite(@User() p: Principal, @Param('id') id: string, @JsonBody(memberInput) req: ReturnType<typeof memberInput>,
    @Res({ passthrough: true }) res: Response) {
    const { created, value } = await this.groups.invite(p, id, req.user_id);
    res.status(created ? 201 : 200);
    return value;
  }

  @Get('group-invites')
  async invites(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    return this.tokens.list(query, path, p, await this.groups.invites(p, query.get('state') ?? '', after, limit + 1), limit, 'invite_id');
  }

  @Post('group-invites/:id/decision') @HttpCode(200)
  decide(@User() p: Principal, @Param('id') id: string, @JsonBody(decisionInput) req: ReturnType<typeof decisionInput>) {
    return this.groups.decide(p, id, req.decision);
  }

  @Delete('groups/:id/members/:user_id') @HttpCode(204)
  remove(@User() p: Principal, @Param('id') id: string, @Param('user_id') user: string) {
    return this.groups.remove(p, id, user);
  }

  @Put('groups/:id/members/:user_id/role')
  role(@User() p: Principal, @Param('id') id: string, @Param('user_id') user: string, @JsonBody(roleInput) req: ReturnType<typeof roleInput>) {
    return this.groups.role(p, id, user, req.role);
  }

  @Post('groups/:id/transfer') @HttpCode(200)
  transfer(@User() p: Principal, @Param('id') id: string, @JsonBody(transferInput) req: ReturnType<typeof transferInput>) {
    return this.groups.transfer(p, id, req.new_owner_user_id);
  }
}

const conversationInput = fields({ type: string, peer_user_id: string, encryption_mode: optional(string), crypto_protocol: optional(string) });
const settingsInput = fields({ pinned: boolean, muted: boolean });
const claimInput = fields({ conversation_id: string, claim_id: string, package_kind: optional(string), target_device_ids: optional(packageTargets) });
const readInput = fields({ read_through_seq: string });

@Controller('v1')
@Access('active')
class MessagesController {
  constructor(private readonly messages: Messages, private readonly tokens: Tokens) {}

  @Post('conversations')
  async open(@User() p: Principal, @JsonBody(conversationInput) req: ReturnType<typeof conversationInput>, @Res({ passthrough: true }) res: Response) {
    const { created, value } = await this.messages.open(p, req.type, req.peer_user_id, req.encryption_mode, req.crypto_protocol);
    res.status(created ? 201 : 200);
    return value;
  }

  @Get('conversations')
  async conversations(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.messages.conversations(p, after, limit + 1);
    return this.tokens.list(query, path, p, items, limit, 'conversation_id');
  }

  @Patch('conversations/:id/settings')
  settings(@User() p: Principal, @Param('id') id: string, @JsonBody(settingsInput) req: ReturnType<typeof settingsInput>) {
    return this.messages.settings(p, id, req.pinned, req.muted);
  }

  @Post('keys/packages')
  publish(@User() p: Principal, @JsonBody(packageInput) req: ReturnType<typeof packageInput>) {
    return this.messages.publishKeys(p, req);
  }

  @Get('keys/packages')
  packageCount(@User() p: Principal) { return this.messages.packageCount(p); }

  @Post('keys/bundles/claim') @HttpCode(200)
  claim(@User() p: Principal, @JsonBody(claimInput) req: ReturnType<typeof claimInput>) {
    return this.messages.claimKeys(p, req.conversation_id, req.claim_id, req.package_kind, req.target_device_ids);
  }

  @Get('keys/devices/:id')
  key(@User() p: Principal, @Param('id') id: string) {
    return this.messages.getKey(p, id);
  }

  @Post('messages')
  async send(@User() p: Principal, @JsonBody(sendInput) req: ReturnType<typeof sendInput>, @Res({ passthrough: true }) res: Response) {
    const { created, value } = await this.messages.send(p, req);
    res.status(created ? 201 : 200);
    return value;
  }

  @Get('conversations/:id/messages')
  history(@User() p: Principal, @Param('id') id: string, @QueryParams() query: URLSearchParams) {
    return this.messages.history(p, id, query);
  }

  @Get('messages/:id')
  message(@User() p: Principal, @Param('id') id: string) { return this.messages.get(p, id); }

  @Get('messages/:id/discussion')
  discussion(@User() p: Principal, @Param('id') id: string) { return this.messages.discussion(p, id); }

  @Post('messages/:id/recall') @HttpCode(200)
  recall(@User() p: Principal, @Param('id') id: string) {
    return this.messages.recall(p, id);
  }

  @Patch('messages/:id/post')
  editPost(@User() p: Principal, @Param('id') id: string, @JsonBody(editPostInput) req: ReturnType<typeof editPostInput>) {
    return this.messages.editPost(p, id, req.content);
  }

  @Delete('messages/:id/view') @HttpCode(204)
  remove(@User() p: Principal, @Param('id') id: string) {
    return this.messages.remove(p, id);
  }

  @Put('conversations/:id/read-cursor')
  read(@User() p: Principal, @Param('id') id: string, @JsonBody(readInput) req: ReturnType<typeof readInput>) {
    return this.messages.markRead(p, id, req.read_through_seq);
  }
}

@Controller('v1/conversations/:id/mls')
@Access('active')
class MlsController {
  constructor(private readonly relay: MlsRelay) {}

  @Get('state')
  state(@User() p: Principal, @Param('id') id: string) {
    return this.relay.state(p, id);
  }

  @Get('updates')
  updates(@User() p: Principal, @Param('id') id: string, @QueryParams() query: URLSearchParams) {
    return this.relay.updates(p, id, query);
  }

  @Post('commits') @HttpCode(200)
  commit(@User() p: Principal, @Param('id') id: string, @MlsCommitBody() body: ReturnType<typeof commitInput>) {
    return this.relay.commit(p, id, body);
  }

  @Post('messages') @HttpCode(200)
  message(@User() p: Principal, @Param('id') id: string, @JsonBody(mlsMessageInput) body: ReturnType<typeof mlsMessageInput>) {
    return this.relay.message(p, id, body);
  }
}

@Controller('v1/sync')
@Access('active')
class SyncController {
  constructor(private readonly sync: Sync) {}

  @Get()
  events(@User() p: Principal, @QueryParams() query: URLSearchParams) {
    return this.sync.events(p, query.get('cursor') ?? '', pageLimit(query));
  }

  @Get('snapshot')
  snapshot(@User() p: Principal, @QueryParams() query: URLSearchParams) {
    return this.sync.snapshot(p, query.get('page_token') ?? '', pageLimit(query));
  }
}

const swagger = fileURLToPath(new URL('../swagger/', import.meta.url));
const swaggerAssets = new Set(['init.js', 'swagger-ui.css', 'swagger-ui-bundle.js', 'swagger-ui-bundle.js.LICENSE.txt', 'LICENSE', 'NOTICE']);

@Controller()
export class DocsController {
  constructor(private readonly config: FixtureConfig) {}

  @Get('openapi.json')
  async openapi(@Res() res: Response) {
    try {
      const spec = await readFile(this.config.openapi);
      JSON.parse(spec.toString('utf8'));
      res.set({ 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }).type('application/json').send(spec);
    } catch {
      res.status(503).type('text/plain').send('OpenAPI document unavailable\n');
    }
  }

  @Get('docs{/}')
  @Header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'")
  @Header('X-Content-Type-Options', 'nosniff')
  docs(@Res() res: Response) {
    if (res.req.path === '/docs/') {
      res.redirect(308, '/docs');
      return;
    }
    res.sendFile('index.html', { root: swagger });
  }

  @Get('docs/assets/:name')
  asset(@Param('name') name: string, @Res() res: Response) {
    if (!swaggerAssets.has(name)) {
      res.status(404).type('text/plain').send('404 page not found\n');
      return;
    }
    res.set('X-Content-Type-Options', 'nosniff');
    if (name === 'LICENSE' || name === 'NOTICE') res.type('text/plain');
    res.sendFile(name, { root: swagger });
  }
}

const uploadInput = fields({ conversation_id: string, ciphertext_size: integer, ciphertext_sha256: string });
const completeInput = fields({ object_version_id: string });

function mediaOrigin(req: Request) {
  const configured = process.env.IM_MEDIA_ORIGIN;
  if (configured) {
    const origin = URL.parse(configured);
    if (origin?.protocol !== 'https:' || origin.origin !== configured) throw unavailable();
    return configured;
  }
  const host = req.get('host');
  if (!host || !/^(?:localhost|127\.[0-9.]+|10\.0\.2\.2|\[::1\])(?::[0-9]+)?$/i.test(host)) throw invalid();
  return 'http://' + host;
}

@Controller('v1/media')
class MediaController {
  constructor(private readonly media: Media) {}

  @Post('uploads') @Access('active')
  create(@User() p: Principal, @Req() req: Request, @JsonBody(uploadInput) input: ReturnType<typeof uploadInput>) {
    return this.media.create(p, mediaOrigin(req), input.conversation_id, input.ciphertext_size, input.ciphertext_sha256);
  }

  @Post('uploads/:id/complete') @HttpCode(200) @Access('active')
  complete(@User() p: Principal, @Param('id') id: string, @JsonBody(completeInput) input: ReturnType<typeof completeInput>) {
    return this.media.complete(p, id, input.object_version_id);
  }

  @Get('attachments/:id/download') @Access('active')
  download(@User() p: Principal, @Req() req: Request, @Param('id') id: string) {
    return this.media.download(p, mediaOrigin(req), id);
  }

  @Put('blob/upload/:token')
  async upload(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    const version = await this.media.upload(token, req);
    res.set('x-amz-version-id', version).status(200).end();
  }

  @Get('blob/download/:token')
  async read(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    const { stream, size, length, range } = await this.media.read(token, req.get('Range'));
    res.set('Accept-Ranges', 'bytes');
    if (!stream) {
      res.set('Content-Range', `bytes */${size}`).status(416).end();
      return;
    }
    if (range) res.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`).status(206);
    res.set({
      'Content-Type': 'application/octet-stream', 'Content-Length': length!, 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff',
    });
    try {
      await pipeline(stream, res);
    } catch (error) {
      if (!res.destroyed) throw error;
    }
  }
}

const configLoginInput = fields({ username: string, password: string });
const configSaveInput = fields({ revision: integer, settings: value => value, credential: string });
const configTestInput = fields({ revision: integer, recipient: string });
const configEnableInput = fields({ revision: integer });

const strictBoolean = (value: unknown) => {
  if (typeof value !== 'boolean') throw invalid();
  return value;
};
const permissionFlag = (value: unknown) => value === undefined ? undefined : strictBoolean(value);
const nodeUserInput = fields({
  account_enabled: permissionFlag, can_create_groups: permissionFlag, can_create_channels: permissionFlag,
});
const nodeCallsInput = fields({ calls_allowed: strictBoolean });
const roomText = (value: unknown) => {
  if (typeof value !== 'string') throw invalid();
  return value;
};
const optionalRoomText = (value: unknown) => value === undefined ? undefined : roomText(value);
const createRoomInput = fields({ name: roomText, description: optionalRoomText, owner_id: roomText });
const roomMetadata = { name: optionalRoomText, description: optionalRoomText, public_name: optionalRoomText, join_approval: permissionFlag };
const updateChannelInput = fields({ ...roomMetadata, publishing_paused: permissionFlag });
const updateGroupInput = fields({ ...roomMetadata, members_can_send: permissionFlag });

@Controller('v1/admin/node')
class NodeAdminController {
  constructor(private readonly admin: ServiceConfigAdmin, private readonly accounts: NodeAccounts, private readonly rooms: NodeRooms,
    private readonly calls: Calls) {}

  private authorize(req: Request, query: URLSearchParams, allowed: string[] = []) {
    const session = this.admin.session(req, req.method !== 'GET');
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw invalid();
    }
    return session.subject_id;
  }

  @Get('users')
  users(@Req() req: Request, @QueryParams() query: URLSearchParams) {
    this.authorize(req, query, ['search', 'after', 'limit', 'scope']);
    return this.accounts.list(query.get('search') ?? '', query.get('after') ?? '', pageLimit(query), query.get('scope') ?? 'current');
  }

  @Patch('users/:id')
  permissions(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string,
    @JsonBody(nodeUserInput) body: ReturnType<typeof nodeUserInput>) {
    const actor = this.authorize(req, query);
    if (Object.values(body).every(value => value === undefined)) throw invalid();
    return this.accounts.patch(id, body, actor);
  }

  private listRooms(kind: 'GROUP' | 'CHANNEL', req: Request, query: URLSearchParams) {
    this.authorize(req, query, ['search', 'after', 'limit']);
    return this.rooms.list(kind, query.get('search') ?? '', query.get('after') ?? '', pageLimit(query));
  }

  @Get('groups')
  listGroups(@Req() req: Request, @QueryParams() query: URLSearchParams) {
    return this.listRooms('GROUP', req, query);
  }

  @Post('groups')
  createGroup(@Req() req: Request, @QueryParams() query: URLSearchParams,
    @JsonBody(createRoomInput) body: ReturnType<typeof createRoomInput>) {
    return this.rooms.create('GROUP', body, this.authorize(req, query));
  }

  @Patch('groups/:id')
  updateGroup(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string,
    @JsonBody(updateGroupInput) body: ReturnType<typeof updateGroupInput>) {
    return this.rooms.patch('GROUP', id, body, this.authorize(req, query));
  }

  @Get('channels')
  listChannels(@Req() req: Request, @QueryParams() query: URLSearchParams) {
    return this.listRooms('CHANNEL', req, query);
  }

  @Post('channels')
  createChannel(@Req() req: Request, @QueryParams() query: URLSearchParams,
    @JsonBody(createRoomInput) body: ReturnType<typeof createRoomInput>) {
    return this.rooms.create('CHANNEL', body, this.authorize(req, query));
  }

  @Patch('channels/:id')
  updateChannel(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string,
    @JsonBody(updateChannelInput) body: ReturnType<typeof updateChannelInput>) {
    return this.rooms.patch('CHANNEL', id, body, this.authorize(req, query));
  }

  @Get('calls')
  callSettings(@Req() req: Request, @QueryParams() query: URLSearchParams) {
    this.authorize(req, query);
    return this.calls.callSettings();
  }

  @Put('calls')
  setCallSettings(@Req() req: Request, @QueryParams() query: URLSearchParams,
    @JsonBody(nodeCallsInput) body: ReturnType<typeof nodeCallsInput>) {
    const actor = this.authorize(req, query);
    return this.calls.setCallSettings(body.calls_allowed, actor);
  }
}

@Controller('v1/admin/service-configuration')
class ServiceConfigController {
  constructor(private readonly service: ServiceConfigAdmin) {}

  @Get('session')
  session(@Req() req: Request) { return this.service.session(req); }

  @Post('session') @HttpCode(200)
  login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @JsonBody(configLoginInput) body: ReturnType<typeof configLoginInput>) {
    return this.service.login(req, res, body.username, body.password);
  }

  @Delete('session') @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) { this.service.logout(req, res); }

  @Get()
  list(@Req() req: Request) { return this.service.list(req); }

  @Put(':kind')
  save(@Req() req: Request, @Param('kind') kind: string, @JsonBody(configSaveInput) body: ReturnType<typeof configSaveInput>) {
    return this.service.save(req, serviceKind(kind), body.revision, body.settings, body.credential);
  }

  @Post(':kind/test') @HttpCode(200)
  test(@Req() req: Request, @Param('kind') kind: string, @JsonBody(configTestInput) body: ReturnType<typeof configTestInput>) {
    return this.service.test(req, serviceKind(kind), body.revision, body.recipient);
  }

  @Post(':kind/enable') @HttpCode(200)
  enable(@Req() req: Request, @Param('kind') kind: string, @JsonBody(configEnableInput) body: ReturnType<typeof configEnableInput>) {
    return this.service.enable(req, serviceKind(kind), body.revision);
  }
}

@Controller('admin/auth')
class AdminAuthController {
  constructor(private readonly admin: Admin) {}

  @Get('login') @Header('Cache-Control', 'no-store') @Header('Referrer-Policy', 'no-referrer')
  login(@Res() res: Response) {
    return this.admin.login(res);
  }

  @Get('callback') @Header('Cache-Control', 'no-store') @Header('Referrer-Policy', 'no-referrer')
  callback(@Req() req: Request, @Res() res: Response, @QueryParams() query: URLSearchParams) {
    return this.admin.callback(req, res, query);
  }
}

@Controller('v1/admin')
class AdminController {
  constructor(private readonly admin: Admin) {}

  @Get('session')
  session(@Req() req: Request) {
    return this.admin.current(req);
  }

  @Delete('session') @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.admin.logout(req, res);
  }

  @Get('reports')
  list(@Req() req: Request, @QueryParams() query: URLSearchParams) {
    return this.admin.list(req, query);
  }

  @Get('reports/:id')
  detail(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string) {
    return this.admin.detail(req, query.get('app_id') || '', id);
  }

  @Get('reports/:id/evidence')
  evidence(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string) {
    return this.admin.evidence(req, query.get('app_id') || '', id);
  }

  @Patch('reports/:id')
  review(@Req() req: Request, @QueryParams() query: URLSearchParams, @Param('id') id: string,
    @JsonBody(fields({ status: string, resolution_note: string })) body: { status: string; resolution_note: string }) {
    return this.admin.review(req, query.get('app_id') || '', id, body);
  }
}

@Controller()
class StatusController {
  constructor(private readonly config: FixtureConfig, private readonly db: Database) {}

  @Get('v1/instance')
  async instance() {
    const { rows } = await this.db.pool.query(
      'SELECT instance_id,name,access_mode FROM im.applications WHERE id=$1', [this.config.app]);
    if (!rows.length) throw unavailable();
    return { ...rows[0], ...(this.config.production ? { connection_mode: this.config.connectionMode, device_proof: 'ED25519_V1', encryption_protocols: ['MLS_1'] } : {}) };
  }

  @Get('healthz')
  @Header('X-IM-Backend', 'NestJS')
  async health() {
    const probe = { text: 'SELECT 1', query_timeout: 2000 };
    await this.db.pool.query(probe);
    if (this.config.connectionMode === 'KEY') return { data: { status: 'ok', fixture_mode: false } };
    return { data: {
      service: 'black-hole-im', app_id: this.config.app, status: 'ok', fixture_mode: !this.config.production,
      ...(this.config.production ? {} : { fixture_profile: this.config.profile }),
    } };
  }

  @Get('v1/ws')
  upgradeRequired(@Res() res: Response) {
    res.set('Upgrade', 'websocket').status(426).type('text/plain').send('WebSocket upgrade required\n');
  }

  @All('v1') @Redirect('/v1/', 301)
  apiRedirect() {}

  @All('v1/{*rest}')
  unsupported() {
    throw notImplemented();
  }
}

@Controller('v1')
class CallsController {
  constructor(private readonly calls: Calls, private readonly tokens: Tokens) {}

  @Get('calls/active') @Access('active')
  active(@User() p: Principal) { return this.calls.active(p); }

  @Get('conversations/:id/calls/active') @Access('active')
  activeInConversation(@User() p: Principal, @Param('id') id: string) { return this.calls.active(p, id); }

  @Get('calls') @Access('active')
  async history(@User() p: Principal, @QueryParams() query: URLSearchParams, @Path() path: string) {
    const { limit, after } = this.tokens.page(query, path, p);
    const items = await this.calls.history(p, limit, after);
    return this.tokens.list(query, path, p, items, limit, 'id');
  }

  @Get('calls/:id') @Access('active')
  view(@User() p: Principal, @Param('id') id: string) { return this.calls.view(p, id); }

  @Post('conversations/:id/calls') @HttpCode(200) @Access('active')
  start(@User() p: Principal, @Param('id') id: string,
    @JsonBody(fields({ client_request_id: string, media_mode: string })) body: { client_request_id: string; media_mode: string }) {
    return this.calls.start(p, id, body.client_request_id, body.media_mode);
  }

  @Post('calls/:id/actions') @HttpCode(200) @Access('active')
  action(@User() p: Principal, @Param('id') id: string,
    @JsonBody(fields({ client_request_id: string, action: string, user_id: optional(string) }))
    body: { client_request_id: string; action: string; user_id?: string }) {
    return this.calls.action(p, id, body.client_request_id, body.action, body.user_id);
  }

  @Post('calls/:id/media-token') @HttpCode(200) @Access('active')
  token(@User() p: Principal, @Param('id') id: string) { return this.calls.token(p, id); }

  @Get('internal/calls/admission') @HttpCode(204)
  async admission(@Req() req: Request) {
    const token = req.get('x-media-token') || req.get('authorization')?.replace(/^Bearer /i, '') || '';
    try { await this.calls.admit(token); }
    catch { throw fail(403, 'FORBIDDEN', 'Media admission denied.'); }
  }

  @Post('internal/calls/webhook') @HttpCode(204)
  async webhook(@Req() req: Request) {
    const body = await readRawBody(req, { limit: payloadLimit, encoding: 'utf8' });
    await this.calls.webhook(body, req.headers.authorization);
  }
}

@Module({
  imports: [IdentityModule, SocialModule, GroupsModule, MessagesModule, SyncModule, MediaModule, PushModule, ReportsModule, ServiceConfigModule, AdminModule, CallsModule, MlsRelayModule],
  controllers: [AuthController, DeviceController, SocialController, GroupsController, MessagesController, MlsController, SyncController, DocsController, MediaController, PushRegistrationController, ReportsController, ServiceConfigController, NodeAdminController, AdminAuthController, AdminController, CallsController, StatusController],
  providers: [
    NodeAccounts, NodeRooms,
    { provide: APP_GUARD, useClass: SessionGuard }, { provide: APP_FILTER, useClass: ApiFilter },
    { provide: APP_INTERCEPTOR, useClass: ResponseEnvelope },
  ],
})
export class HttpModule {}
