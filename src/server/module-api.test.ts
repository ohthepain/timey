import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Module } from '~/types/Module';
import { Route } from '~/routes/api/modules';
import { deleteContent } from '~/repositories/contentDeletion';
import { requireDomainUser } from '~/server/domain-session';
import { moduleRepository } from '~/repositories/moduleRepository';

vi.mock('~/server/domain-session', () => ({ requireDomainUser: vi.fn() }));
vi.mock('~/repositories/contentDeletion', () => ({ deleteContent: vi.fn() }));
vi.mock('~/repositories/moduleRepository', () => ({
  moduleRepository: { getAllModules: vi.fn(), createModule: vi.fn(), updateModule: vi.fn() },
}));

const handlers = Route.options.server!.handlers as unknown as {
  GET: () => Promise<Response>;
  DELETE: (ctx: { request: Request }) => Promise<Response>;
  POST: (ctx: { request: Request }) => Promise<Response>;
  PUT: (ctx: { request: Request }) => Promise<Response>;
};
const request = (body: unknown, method = 'POST') => ({
  request: new Request('http://localhost/api/modules', { method, body: JSON.stringify(body) }),
});

describe('module API write boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireDomainUser).mockResolvedValue({ userId: 'trusted' });
  });
  it('returns session and profile denials before either write reaches the repository', async () => {
    for (const status of [401, 503]) {
      vi.mocked(requireDomainUser).mockRejectedValue(new Response('Unavailable', { status }));
      expect((await handlers.POST(request({ title: 'Module', methodId: 'parent' }))).status).toBe(status);
      expect((await handlers.PUT(request({ id: 'selected', title: 'Edited' }))).status).toBe(status);
    }
    expect(moduleRepository.createModule).not.toHaveBeenCalled();
    expect(moduleRepository.updateModule).not.toHaveBeenCalled();
  });

  it('rejects unknown authority fields and malformed JSON before either write', async () => {
    for (const field of ['authorId', 'userId', 'role', 'token', 'enableAdmin']) {
      const create = await handlers.POST(request({ title: 'Module', methodId: 'parent', [field]: 'forged' }));
      const update = await handlers.PUT(request({ id: 'selected', title: 'Edited', [field]: 'forged' }));
      expect([create.status, update.status], field).toEqual([400, 400]);
    }
    const invalidJson = new Request('http://localhost/api/modules', { method: 'PUT', body: '{' });
    const invalid = await handlers.PUT({ request: invalidJson });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'Invalid JSON' });
    expect(moduleRepository.createModule).not.toHaveBeenCalled();
    expect(moduleRepository.updateModule).not.toHaveBeenCalled();
  });

  it('uses the trusted identity for creation and moving a selected module', async () => {
    const created = new Module({ id: 'created', title: 'Module', methodId: 'parent' });
    vi.mocked(moduleRepository.createModule).mockResolvedValue(created);
    const create = await handlers.POST(request({ title: 'Module', methodId: 'parent' }));
    expect(create.status).toBe(201);
    expect(await create.json()).toMatchObject({ id: 'created', title: 'Module', methodId: 'parent' });
    expect(moduleRepository.createModule).toHaveBeenCalledWith({ title: 'Module', methodId: 'parent' }, 'trusted');

    vi.mocked(moduleRepository.updateModule).mockResolvedValue(new Module({ id: 'selected', title: 'Module' }));
    const result = await handlers.PUT(request({ id: 'selected', methodId: 'destination' }));
    expect(result.status).toBe(200);
    expect(moduleRepository.updateModule).toHaveBeenCalledWith(
      'selected',
      { id: 'selected', methodId: 'destination' },
      'trusted'
    );
  });
});

it('serves the module list and reports a repository failure as a server error', async () => {
  const module = new Module({ id: 'listed', title: 'Listed', methodId: 'parent' });
  vi.mocked(moduleRepository.getAllModules)
    .mockResolvedValueOnce([module])
    .mockRejectedValueOnce(new Error('Unavailable'));
  const listed = await handlers.GET();
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({ modules: [{ id: 'listed', methodId: 'parent' }] });
  const unavailable = await handlers.GET();
  expect(unavailable.status).toBe(500);
  expect(await unavailable.json()).toEqual({ error: 'Failed to get methods' });
});

it('deletes only the requested module for the authenticated identity', async () => {
  vi.mocked(requireDomainUser).mockResolvedValue({ userId: 'trusted' });
  const forged = await handlers.DELETE(request({ id: 'selected', userId: 'forged' }, 'DELETE'));
  expect(forged.status).toBe(400);
  expect(deleteContent).not.toHaveBeenCalled();

  const denied = new Response('Deletion denied', { status: 403 });
  vi.mocked(deleteContent).mockRejectedValueOnce(denied).mockResolvedValueOnce({ success: true });
  expect(await handlers.DELETE(request({ id: 'selected' }, 'DELETE'))).toBe(denied);
  const deleted = await handlers.DELETE(request({ id: 'selected' }, 'DELETE'));
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ success: true });
  expect(deleteContent).toHaveBeenLastCalledWith('module', 'selected', 'trusted');
});
