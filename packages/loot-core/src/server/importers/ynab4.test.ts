import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setBuffer } from '#server/budget/actions';
import { send } from '#server/main-app';
import { makeChild } from '#shared/transactions';

import {
  doImport,
  getBudgetNotes,
  getDeferredIncomeHolds,
  importTransactions,
} from './ynab4';
import type { MonthlyBudget, MonthlySubCategoryBudget } from './ynab4-types';
import type * as YNAB4 from './ynab4-types';

vi.mock('#server/main-app', () => ({
  send: vi.fn(),
}));

vi.mock('#server/budget/actions', () => ({
  setBuffer: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(send).mockReset();
  vi.mocked(setBuffer).mockReset();
});

describe('importTransactions', () => {
  it('gives non-transfer split children the parent payee and keeps transfer children on the transfer payee', async () => {
    const entityIdMap = new Map<string, string>([
      ['ynab-account-1', 'actual-account-1'],
      ['ynab-account-2', 'actual-account-2'],
      ['ynab-payee-1', 'actual-payee-1'],
      ['ynab-category-1', 'actual-category-1'],
    ]);

    // Shaped like a real YNAB4 export: the payee lives on the parent only,
    // sub transactions carry no payeeId.
    const split = {
      entityId: 'txn-split',
      accountId: 'ynab-account-1',
      payeeId: 'ynab-payee-1',
      categoryId: 'Category/__Split__',
      amount: -1000,
      date: '2024-10-07',
      cleared: 'Uncleared',
      subTransactions: [
        {
          entityId: 'sub-1',
          amount: -50,
          categoryId: 'ynab-category-1',
        },
        {
          entityId: 'sub-2',
          amount: -950,
          categoryId: null,
          targetAccountId: 'ynab-account-2',
          transferTransactionId: 'txn-transfer-in',
        },
      ],
    };
    const transferIn = {
      entityId: 'txn-transfer-in',
      accountId: 'ynab-account-2',
      amount: 950,
      date: '2024-10-07',
      cleared: 'Uncleared',
      targetAccountId: 'ynab-account-1',
      transferTransactionId: 'sub-2',
    };

    vi.mocked(send).mockImplementation(async (name: string) => {
      switch (name) {
        case 'api/categories-get':
          return [{ id: 'income-id', name: 'Income' }];
        case 'api/accounts-get':
          return [
            { id: 'actual-account-1', offbudget: false },
            { id: 'actual-account-2', offbudget: false },
          ];
        case 'api/payees-get':
          return [
            { id: 'transfer-payee-1', transfer_acct: 'actual-account-1' },
            { id: 'transfer-payee-2', transfer_acct: 'actual-account-2' },
          ];
        case 'api/transactions-add':
          return null;
        default:
          throw new Error(`Unexpected send call: ${name}`);
      }
    });

    await importTransactions(
      {
        payees: [{ entityId: 'ynab-payee-1', name: 'Some Payee' }],
        accounts: [],
        transactions: [split, transferIn],
      } as unknown as YNAB4.YFull,
      entityIdMap,
      vi.fn(),
    );

    const imported = vi
      .mocked(send)
      .mock.calls.filter(([name]) => name === 'api/transactions-add')
      .flatMap(([, args]) => args.transactions);
    const parent = imported.find(t => t.id === entityIdMap.get('txn-split'));

    expect(parent.payee).toBe('actual-payee-1');
    expect(parent.imported_payee).toBe('Some Payee');

    const [child, transferChild] = parent.subtransactions;
    // No payee key at all, so makeChild falls back to the parent payee
    expect(child).not.toHaveProperty('payee');
    expect(child.transfer_id).toBeNull();
    expect(makeChild(parent, child).payee).toBe('actual-payee-1');

    expect(transferChild.payee).toBe('transfer-payee-2');
    expect(transferChild.transfer_id).toBe(entityIdMap.get('txn-transfer-in'));
  });
});

function categoryBudget(
  overrides: Partial<MonthlySubCategoryBudget> = {},
): MonthlySubCategoryBudget {
  return {
    entityType: 'monthlyCategoryBudget',
    categoryId: 'A5',
    budgeted: 100,
    entityVersion: 'A-1',
    entityId: 'category-budget',
    parentMonthlyBudgetId: 'october',
    ...overrides,
  };
}

const entityIdMap = new Map([
  ['A5', 'actual-category'],
  ['deleted', 'actual-deleted'],
  ['empty', 'actual-empty'],
  ['missing-note', 'actual-missing-note'],
]);

describe('doImport', () => {
  it('preserves group notes alongside month and category budget notes', async () => {
    const data = {
      accounts: [],
      payees: [],
      transactions: [],
      scheduledTransactions: [],
      fileMetaData: {
        entityType: 'fileMetaData',
        budgetDataVersion: '4.2',
        currentKnowledge: 'A-1',
      },
      budgetMetaData: {
        entityType: 'budgetMetaData',
        strictBudget: 'true',
        entityVersion: 'A-1',
        currencyLocale: 'en_US',
        budgetType: 'Personal',
        dateLocale: 'en_US',
        entityId: 'budget',
      },
      masterCategories: [
        {
          entityType: 'masterCategory',
          entityId: 'A4',
          entityVersion: 'A-1',
          name: 'Sample Category',
          note: 'SAMPLE GROUP NOTE',
          type: 'OUTFLOW',
          expanded: true,
          deleteable: true,
          sortableIndex: 0,
          subCategories: [
            {
              entityType: 'subCategory',
              entityId: 'A5',
              entityVersion: 'A-1',
              masterCategoryId: 'A4',
              name: 'Sample Subcategory',
              type: 'OUTFLOW',
              sortableIndex: 0,
            },
          ],
        },
      ],
      monthlyBudgets: [
        {
          entityType: 'monthlyBudget',
          entityId: 'october',
          entityVersion: 'A-1',
          month: '2026-10-01',
          note: 'SAMPLE NOTE 1',
          monthlySubCategoryBudgets: [
            categoryBudget({ note: 'SAMPLE NOTE 2' }),
          ],
        },
      ],
    } satisfies YNAB4.YFull;

    vi.mocked(send).mockImplementation(async name => {
      switch (name) {
        case 'api/category-group-create':
          return 'actual-group';
        case 'api/category-create':
          return 'actual-category';
        case 'api/categories-get':
          return [{ id: 'income', name: 'Income' }];
        case 'api/accounts-get':
        case 'api/payees-get':
          return [];
        default:
          return null;
      }
    });

    await doImport(data);

    expect(
      vi.mocked(send).mock.calls.filter(([name]) => name === 'notes-save'),
    ).toEqual([
      ['notes-save', { id: 'actual-group', note: 'SAMPLE GROUP NOTE' }],
      ['notes-save', { id: 'budget-2026-10', note: 'SAMPLE NOTE 1' }],
      ['notes-save', { id: 'actual-category-2026-10', note: 'SAMPLE NOTE 2' }],
    ]);
    expect(send).toHaveBeenCalledWith('api/budget-set-amount', {
      month: '2026-10',
      categoryId: 'actual-category',
      amount: 10000,
    });
  });
});

describe('getBudgetNotes', () => {
  it('imports month and mapped category notes, skipping tombstones and empty or unmapped notes', () => {
    const budget = {
      entityType: 'monthlyBudget',
      month: '2026-10-01',
      note: 'SAMPLE NOTE 1',
      entityVersion: 'A-1',
      entityId: 'october',
      monthlySubCategoryBudgets: [
        categoryBudget({ note: 'SAMPLE NOTE 2' }),
        categoryBudget({
          categoryId: 'deleted',
          note: 'Deleted note',
          isTombstone: true,
        }),
        categoryBudget({ categoryId: 'empty', note: '' }),
        categoryBudget({ categoryId: 'missing-note', budgeted: 0 }),
        categoryBudget({ categoryId: 'unmapped', note: 'Unmapped note' }),
      ],
    } satisfies MonthlyBudget;

    expect(getBudgetNotes(budget, entityIdMap)).toEqual([
      { id: 'budget-2026-10', note: 'SAMPLE NOTE 1' },
      { id: 'actual-category-2026-10', note: 'SAMPLE NOTE 2' },
    ]);
  });

  it.each([undefined, ''])('skips a month note of %s', note => {
    const budget = {
      entityType: 'monthlyBudget',
      month: '2026-10-01',
      note,
      entityVersion: 'A-1',
      entityId: 'october',
      monthlySubCategoryBudgets: [],
    } satisfies MonthlyBudget;

    expect(getBudgetNotes(budget, entityIdMap)).toEqual([]);
  });
});

describe('getDeferredIncomeHolds', () => {
  const data = {
    accounts: [
      { entityId: 'checking', onBudget: true },
      { entityId: 'savings', onBudget: true },
      { entityId: 'tracking', onBudget: false },
    ],
    transactions: [
      // Salary meant for next month, as in the issue's reproducer.
      {
        entityId: 'salary',
        accountId: 'checking',
        categoryId: 'Category/__DeferredIncome__',
        amount: 100000,
        date: '2026-12-19',
      },
      // A split with one deferred line and one deleted deferred line.
      {
        entityId: 'split',
        accountId: 'savings',
        categoryId: 'Category/__Split__',
        amount: 300,
        date: '2026-12-02',
        subTransactions: [
          {
            entityId: 'split-1',
            categoryId: 'Category/__DeferredIncome__',
            amount: 250,
          },
          {
            entityId: 'split-2',
            categoryId: 'Category/__ImmediateIncome__',
            amount: 50,
          },
          {
            entityId: 'split-3',
            categoryId: 'Category/__DeferredIncome__',
            amount: 999,
            isTombstone: true,
          },
        ],
      },
      // Income for this month is not held.
      {
        entityId: 'bonus',
        accountId: 'checking',
        categoryId: 'Category/__ImmediateIncome__',
        amount: 500,
        date: '2026-12-20',
      },
      // Off-budget accounts and deleted transactions are ignored.
      {
        entityId: 'off-budget',
        accountId: 'tracking',
        categoryId: 'Category/__DeferredIncome__',
        amount: 700,
        date: '2026-12-21',
      },
      {
        entityId: 'deleted',
        accountId: 'checking',
        categoryId: 'Category/__DeferredIncome__',
        amount: 800,
        date: '2026-12-22',
        isTombstone: true,
      },
      // A month whose deferred income nets to a refund holds nothing.
      {
        entityId: 'refund',
        accountId: 'checking',
        categoryId: 'Category/__DeferredIncome__',
        amount: -40,
        date: '2026-11-05',
      },
    ],
  } as unknown as YNAB4.YFull;

  it('sums deferred income per month on budget accounts only', () => {
    expect(getDeferredIncomeHolds(data)).toEqual(
      new Map([['2026-12', 10025000]]),
    );
  });

  it('holds the deferred income for next month when importing budgets', async () => {
    vi.mocked(send).mockImplementation(async name => {
      switch (name) {
        case 'api/account-create':
          return 'actual-checking';
        case 'api/categories-get':
          return [{ id: 'income', name: 'Income' }];
        case 'api/accounts-get':
          return [{ id: 'actual-checking', offbudget: false }];
        case 'api/payees-get':
          return [];
        default:
          return null;
      }
    });

    await doImport({
      accounts: [
        { entityId: 'checking', accountName: 'Checking', onBudget: true },
      ],
      payees: [],
      masterCategories: [],
      monthlyBudgets: [],
      transactions: [data.transactions[0]],
    } as unknown as YNAB4.YFull);

    // The transaction keeps its date and the Income category...
    expect(send).toHaveBeenCalledWith(
      'api/transactions-add',
      expect.objectContaining({
        transactions: [
          expect.objectContaining({
            category: 'income',
            date: '2026-12-19',
            amount: 10000000,
          }),
        ],
      }),
    );
    // ...and the same amount is held for next month in December.
    expect(setBuffer).toHaveBeenCalledWith('2026-12', 10000000);
    expect(setBuffer).toHaveBeenCalledTimes(1);
  });
});
