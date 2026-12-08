/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import ModelsPage from '../ModelsPage';

vi.mock('../../utils/api', () => ({
  getAdminModels: vi.fn(),
  putAdminModels: vi.fn(),
}));

import { getAdminModels } from '../../utils/api';

const mockedGet = getAdminModels as unknown as ReturnType<typeof vi.fn>;

function rowFor(label: string): HTMLElement {
  const cell = screen.getByText(label, { selector: 'td' });
  return cell.closest('tr') as HTMLElement;
}

describe('ModelsPage', () => {
  afterEach(cleanup);

  it('shows the model for every role the server lists, including the specialist roles', async () => {
    mockedGet.mockResolvedValue({
      defaults: { embedding: 'openai/text-embedding-3-small' },
      roles: [
        { role: 'planner', override: null, researchModel: 'vendor/planner-model', otherModels: [] },
        {
          role: 'section_drafter',
          override: null,
          researchModel: 'vendor/writer-model',
          otherModels: [{ model: 'vendor/other-model', usedFor: 'PATENT_GAP_ANALYSIS' }],
        },
        { role: 'market_scout', override: null, researchModel: 'vendor/scout-model', otherModels: [] },
      ],
      overrides: {},
      embeddingOverride: null,
    });
    render(<ModelsPage />);

    expect(await screen.findByText('29 agent roles')).toBeInTheDocument();
    expect(within(rowFor('Planner')).getByText('vendor/planner-model')).toBeInTheDocument();
    expect(within(rowFor('Section drafter')).getByText('vendor/writer-model')).toBeInTheDocument();
    expect(within(rowFor('Section drafter')).getByText('vendor/other-model (patent gap analysis)')).toBeInTheDocument();
    expect(within(rowFor('Market scout')).getByText('vendor/scout-model')).toBeInTheDocument();
  });

  it('still fills the rows from an older server that names roles by their role key', async () => {
    mockedGet.mockResolvedValue({
      defaults: {
        embedding: 'openai/text-embedding-3-small',
        planner: 'vendor/planner-model',
        section_drafter: 'vendor/writer-model',
        sourceClassClassifier: 'vendor/classifier-model',
      },
      overrides: {},
      embeddingOverride: null,
    });
    render(<ModelsPage />);

    expect(await screen.findByText('29 agent roles')).toBeInTheDocument();
    expect(within(rowFor('Section drafter')).getByText('vendor/writer-model')).toBeInTheDocument();
    expect(within(rowFor('Source class classifier')).getByText('vendor/classifier-model')).toBeInTheDocument();
  });
});
