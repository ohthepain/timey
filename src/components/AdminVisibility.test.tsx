// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, getDefaultNormalizer, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { ComponentType } from 'react';
import { Route } from '~/routes/method.$id';
import { ModuleViewer } from './ModuleViewer';
import { Module } from '~/types/Module';
import { setPracticeUser } from '~/state/privatePractice';
import { usePersistedStore } from '~/state/PersistedStore';
import { createBeatServerFn } from '~/services/beatService';

const normalize = getDefaultNormalizer();

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options, useParams: () => ({ id: 'method' }) }),
  useRouter: () => ({ invalidate: vi.fn() }),
  Link: 'a',
}));
vi.mock('~/services/methodService', () => ({
  getMethodByIdServerFn: async () => ({
    id: 'method',
    authorId: 'owner',
    title: 'Same method',
    index: 7,
    createdAt: '2026-01-01',
    modifiedAt: '2026-01-02',
    modules: [{ id: 'module', title: 'Same module', authorId: 'owner' }],
  }),
}));
vi.mock('~/services/moduleService', () => ({}));
vi.mock('~/services/beatService', () => ({ createBeatServerFn: vi.fn() }));
vi.mock('./ScoreView', () => ({ ScoreView: () => null }));
vi.mock('./useBeatPractice', () => ({ useBeatPractice: () => ({}) }));
vi.mock('./Transport', () => ({ Transport: () => null }));
vi.mock('./PracticeFeedback', () => ({ PracticeFeedback: () => null }));

const MethodPage = Route.options.component as ComponentType;
function showModule(withBeat = true) {
  const module = new Module({
    id: 'module',
    title: 'Same module',
    authorId: 'owner',
    beats: withBeat ? [{ id: 'beat', authorId: 'owner', name: 'Existing beat' }] : [],
  });
  return render(<ModuleViewer module={module} beatProgress={[]} onCreated={vi.fn()} />);
}

afterEach(() => {
  cleanup();
  setPracticeUser(null);
  usePersistedStore.setState({ enableAdmin: false });
});

const viewers = [
  { user: 'owner', admin: true },
  { user: 'other', admin: true },
  { user: 'owner', admin: false },
  { user: 'other', admin: false },
  { user: null, admin: false },
];

it.each(viewers)(
  'shows method metadata by designation and module controls by ownership for $user admin=$admin',
  async ({ user, admin }) => {
    setPracticeUser(user, admin);
    usePersistedStore.setState({ enableAdmin: !admin });
    const { container } = render(<MethodPage />);
    await screen.findByText('Same method');
    const owner = user === 'owner';
    expect(screen.queryByRole('button', { name: 'Add Module' }) !== null).toBe(owner);
    expect((screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(!owner);
    if (admin) {
      fireEvent.click(screen.getByText('Method details'));
      const details = container.querySelector('details')!;
      expect(details.open).toBe(true);
      for (const field of [
        'Index: 7',
        'Author ID: owner',
        'Created At: 2026-01-01T00:00:00.000Z',
        'Modified At: 2026-01-02T00:00:00.000Z',
      ])
        expect(within(details).getByText(field)).toBeVisible();
    } else {
      expect(container.querySelector('details,summary')).toBeNull();
      expect(normalize(container.textContent ?? '')).not.toMatch(
        /Method details|Index: 7|Author ID:|Created At:|Modified At:/
      );
    }
  }
);

it.each(viewers)('preserves existing beat permissions for $user admin=$admin', async ({ user, admin }) => {
  setPracticeUser(user, admin);
  usePersistedStore.setState({ enableAdmin: !admin });
  const { container } = showModule();
  expect(screen.getByText('Existing beat')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Copy' }) !== null).toBe(Boolean(user));
  for (const name of ['Edit', 'Delete']) expect(screen.queryByRole('button', { name }) !== null).toBe(user === 'owner');
  if (admin && user === 'owner') {
    const editor = within(screen.getByRole('region', { name: 'New beat' }));
    fireEvent.change(editor.getByPlaceholderText('Enter beat name'), { target: { value: 'My beat' } });
    fireEvent.click(editor.getByRole('button', { name: 'Add Bar' }));
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(createBeatServerFn).toHaveBeenCalledWith({
        data: expect.objectContaining({ name: 'My beat', moduleId: 'module' }),
      })
    );
  } else {
    expect(container.querySelector('hr,section[aria-label="New beat"],input')).toBeNull();
    expect(normalize(container.textContent ?? '')).not.toMatch(/New Beat|Add Bar|Save|create beats/);
  }
});

it('leaves no invitation on an empty module for an ordinary author', () => {
  setPracticeUser('owner');
  const { container } = showModule(false);
  expect(normalize(container.textContent ?? '')).toMatch(/^Same moduleNo beats yet\.$/);
});
