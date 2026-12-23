/** Milestone-template operations and template resolution for contract creation. */
import { parseAmount } from '../amount';
import { HttpError } from '../amount-error';
import { MAX_MILESTONES, type StoreContext } from './core';
import { type InternalContract, type InternalTemplate, type Template, type TemplateMode } from './types';

export const toPublicTemplate = (t: InternalTemplate): Template => ({
  ...t,
  milestones: t.milestones.map((m) =>
    m.amount !== undefined
      ? { title: m.title, amount: Number(m.amount), amountUnits: m.amount.toString() }
      : { title: m.title, percentBps: m.percentBps },
  ),
});

// --- Milestone templates ---

export function getInternalTemplate(store: StoreContext, id: number): InternalTemplate {
  const t = store.templates.get(id);
  if (!t) throw new HttpError(404, 'template_not_found', `Template ${id} not found`);
  return t;
}

export function parseTemplateMilestones(store: StoreContext, mode: unknown, raw: unknown): InternalTemplate['milestones'] {
  if (mode !== 'fixed' && mode !== 'percent') throw new HttpError(400, 'invalid_mode', "mode must be 'fixed' or 'percent'");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, 'invalid_milestones', 'milestones must be a non-empty array');
  }
  if (raw.length > MAX_MILESTONES) throw new HttpError(400, 'invalid_milestones', `at most ${MAX_MILESTONES} milestones`);
  const out = raw.map((m: unknown, index: number) => {
    const r = (m ?? {}) as { title?: unknown; amount?: unknown; percentBps?: unknown };
    const title = typeof r.title === 'string' && r.title ? r.title : `Milestone ${index + 1}`;
    if (mode === 'fixed') {
      if (r.percentBps !== undefined) throw new HttpError(400, 'invalid_milestones', 'fixed mode milestones must not have percentBps');
      return { title, amount: parseAmount(r.amount, `milestone ${index} amount`) };
    }
    if (r.amount !== undefined) throw new HttpError(400, 'invalid_milestones', 'percent mode milestones must not have amount');
    const bps = r.percentBps;
    if (typeof bps !== 'number' || !Number.isInteger(bps) || bps <= 0 || bps > 10000) {
      throw new HttpError(400, 'invalid_percent', `milestone ${index} percentBps must be a positive integer`);
    }
    return { title, percentBps: bps };
  });
  if (mode === 'percent' && out.reduce((sum, m) => sum + (m.percentBps ?? 0), 0) !== 10000) {
    throw new HttpError(400, 'invalid_template', 'percentBps must sum to exactly 10000');
  }
  return out;
}

/** Expand a template into contract milestones; percent mode floors each share and puts the remainder on the last. */
export function resolveTemplate(store: StoreContext, t: InternalTemplate, budgetRaw: unknown): InternalContract['milestones'] {
  if (t.mode === 'fixed') {
    if (budgetRaw !== undefined) {
      throw new HttpError(400, 'invalid_budget', 'budget must not be provided for fixed mode templates');
    }
    return t.milestones.map((m, index) => ({ index, title: m.title, amount: m.amount as bigint, released: false }));
  }
  if (budgetRaw === undefined) throw new HttpError(400, 'invalid_budget', 'budget is required for percent mode templates');
  const budget = parseAmount(budgetRaw, 'budget');
  const milestones = t.milestones.map((m, index) => ({
    index,
    title: m.title,
    amount: (budget * BigInt(m.percentBps ?? 0)) / 10000n,
    released: false,
  }));
  const remainder = budget - milestones.reduce((sum, m) => sum + m.amount, 0n);
  milestones[milestones.length - 1].amount += remainder;
  if (milestones.some((m) => m.amount <= 0n)) {
    throw new HttpError(400, 'invalid_budget', 'budget is too small: every milestone must get a positive amount');
  }
  return milestones;
}

export function listTemplates(store: StoreContext, filter: { owner?: string } = {}): Template[] {
  return [...store.templates.values()].filter((t) => !filter.owner || t.owner === filter.owner).map(toPublicTemplate);
}

export function getTemplate(store: StoreContext, id: number): Template {
  return toPublicTemplate(store.getInternalTemplate(id));
}

export function createTemplate(store: StoreContext, input: { owner?: unknown; name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown }): Template {
  const { owner, name, description, mode } = input;
  if (typeof owner !== 'string' || !owner) throw new HttpError(400, 'invalid_owner', 'owner is required');
  if (typeof name !== 'string' || !name || name.length > 80) {
    throw new HttpError(400, 'invalid_name', 'name is required (max 80 characters)');
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
    throw new HttpError(400, 'invalid_description', 'description must be a string (max 500 characters)');
  }
  const milestones = store.parseTemplateMilestones(mode, input.milestones);
  const now = store.nowIso();
  const t: InternalTemplate = {
    id: store.nextTemplateId++,
    owner,
    name,
    description: description as string | undefined,
    mode: mode as TemplateMode,
    milestones,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.templates.set(t.id, t);
  return toPublicTemplate(t);
}

/** Owner-only; bumps `version`. Contracts already created keep their copied milestones. */
export function updateTemplate(store: StoreContext, 
  id: number,
  owner: unknown,
  input: { name?: unknown; description?: unknown; mode?: unknown; milestones?: unknown },
): Template {
  const t = store.getInternalTemplate(id);
  if (t.owner !== owner) throw new HttpError(403, 'forbidden', 'Only the owner can update this template');
  const { name, description } = input;
  if (name !== undefined && (typeof name !== 'string' || !name || name.length > 80)) {
    throw new HttpError(400, 'invalid_name', 'name is required (max 80 characters)');
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
    throw new HttpError(400, 'invalid_description', 'description must be a string (max 500 characters)');
  }
  const mode = input.mode ?? t.mode;
  if (input.mode !== undefined && input.milestones === undefined && input.mode !== t.mode) {
    throw new HttpError(400, 'invalid_milestones', 'changing mode requires milestones for the new mode');
  }
  // Validate everything before mutating so a rejected update leaves the template unchanged.
  const milestones = input.milestones !== undefined ? store.parseTemplateMilestones(mode, input.milestones) : undefined;
  if (name !== undefined) t.name = name as string;
  if (description !== undefined) t.description = description as string;
  t.mode = mode as TemplateMode;
  if (milestones) t.milestones = milestones;
  t.version += 1;
  t.updatedAt = store.nowIso();
  return toPublicTemplate(t);
}

export function deleteTemplate(store: StoreContext, id: number, owner: unknown): void {
  const t = store.getInternalTemplate(id);
  if (t.owner !== owner) throw new HttpError(403, 'forbidden', 'Only the owner can delete this template');
  store.templates.delete(id);
}
