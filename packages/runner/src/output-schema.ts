/**
 * Structured model output. Model output is untrusted data: it is parsed strictly (the whole reply, or
 * a single fenced block), validated against a restricted JSON-Schema subset and never interpreted as
 * authority. Unsupported schema keywords are rejected when the workflow is loaded (fail-closed).
 */

export type SchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

export interface JsonSchemaLite {
  readonly type: SchemaType;
  readonly properties?: Readonly<Record<string, JsonSchemaLite>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchemaLite;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

export type VerdictValue = 'PASS' | 'FAIL' | 'NEEDS_HUMAN';

export interface Verdict {
  readonly verdict: VerdictValue;
  readonly reasons: readonly string[];
}

export const VERDICT_SCHEMA: JsonSchemaLite = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL', 'NEEDS_HUMAN'] },
    reasons: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 500 },
      minItems: 1,
      maxItems: 20,
    },
  },
  required: ['verdict', 'reasons'],
  additionalProperties: false,
};

export type OutputSpec =
  | { readonly type: 'text' }
  | { readonly type: 'verdict'; readonly repairAttempts: number }
  | { readonly type: 'changes'; readonly repairAttempts: number }
  | { readonly type: 'json'; readonly schema: JsonSchemaLite; readonly repairAttempts: number };

export const DEFAULT_REPAIR_ATTEMPTS = 1;
export const MAX_REPAIR_ATTEMPTS = 3;
export const MAX_STRUCTURED_OUTPUT_BYTES = 256 * 1024;

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
]);
const MAX_SCHEMA_DEPTH = 8;
const MAX_ERRORS = 10;

/** Validates a workflow-supplied schema; throws on anything outside the supported subset. */
export function parseSchemaLite(raw: unknown, label = 'schema', depth = 0): JsonSchemaLite {
  if (depth > MAX_SCHEMA_DEPTH) throw new Error(`${label} is nested too deeply`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const schema = raw as Record<string, unknown>;
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYS.has(key)) throw new Error(`${label} uses unsupported keyword "${key}"`);
  }
  if (typeof schema.type !== 'string' || !SCHEMA_TYPES.has(schema.type)) {
    throw new Error(`${label}.type must be one of ${[...SCHEMA_TYPES].join(', ')}`);
  }
  const out: Record<string, unknown> = { type: schema.type };

  if (schema.properties !== undefined) {
    if (schema.type !== 'object') throw new Error(`${label}.properties requires type object`);
    if (
      !schema.properties ||
      typeof schema.properties !== 'object' ||
      Array.isArray(schema.properties)
    ) {
      throw new Error(`${label}.properties must be an object`);
    }
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, child]) => [
        name,
        parseSchemaLite(child, `${label}.properties.${name}`, depth + 1),
      ]),
    );
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((entry) => typeof entry !== 'string')
    ) {
      throw new Error(`${label}.required must be an array of strings`);
    }
    const properties = (out.properties ?? {}) as Record<string, unknown>;
    for (const name of schema.required as string[]) {
      if (!(name in properties))
        throw new Error(`${label}.required names unknown property "${name}"`);
    }
    out.required = [...(schema.required as string[])];
  }
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties !== 'boolean') {
      throw new Error(`${label}.additionalProperties must be a boolean`);
    }
    out.additionalProperties = schema.additionalProperties;
  }
  if (schema.items !== undefined) {
    if (schema.type !== 'array') throw new Error(`${label}.items requires type array`);
    out.items = parseSchemaLite(schema.items, `${label}.items`, depth + 1);
  }
  if (schema.enum !== undefined) {
    if (
      !Array.isArray(schema.enum) ||
      schema.enum.length === 0 ||
      schema.enum.some(
        (entry) => !['string', 'number', 'boolean'].includes(typeof entry) && entry !== null,
      )
    ) {
      throw new Error(`${label}.enum must be a non-empty array of scalars`);
    }
    out.enum = [...(schema.enum as unknown[])];
  }
  for (const key of ['minItems', 'maxItems', 'minLength', 'maxLength'] as const) {
    if (schema[key] !== undefined) {
      if (!Number.isInteger(schema[key]) || (schema[key] as number) < 0) {
        throw new Error(`${label}.${key} must be a non-negative integer`);
      }
      out[key] = schema[key];
    }
  }
  for (const key of ['minimum', 'maximum'] as const) {
    if (schema[key] !== undefined) {
      if (typeof schema[key] !== 'number' || !Number.isFinite(schema[key])) {
        throw new Error(`${label}.${key} must be a finite number`);
      }
      out[key] = schema[key];
    }
  }
  return out as unknown as JsonSchemaLite;
}

/** Returns validation error paths/constraints only — never echoes model-provided values. */
export function validateAgainstSchema(value: unknown, schema: JsonSchemaLite, at = '$'): string[] {
  const errors: string[] = [];
  const add = (message: string): void => {
    if (errors.length < MAX_ERRORS) errors.push(`${at}: ${message}`);
  };

  const actual =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : typeof value === 'object'
          ? 'object'
          : typeof value;
  const typeOk =
    schema.type === 'integer'
      ? typeof value === 'number' && Number.isInteger(value)
      : schema.type === 'number'
        ? typeof value === 'number' && Number.isFinite(value)
        : actual === schema.type;
  if (!typeOk) {
    add(`expected ${schema.type}, got ${actual}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value as never))
    add('value is not one of the allowed options');

  if (schema.type === 'string') {
    const text = value as string;
    if (schema.minLength !== undefined && text.length < schema.minLength)
      add(`shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && text.length > schema.maxLength)
      add(`longer than ${schema.maxLength}`);
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    const number = value as number;
    if (schema.minimum !== undefined && number < schema.minimum)
      add(`below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && number > schema.maximum)
      add(`above maximum ${schema.maximum}`);
  }
  if (schema.type === 'array') {
    const list = value as unknown[];
    if (schema.minItems !== undefined && list.length < schema.minItems)
      add(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && list.length > schema.maxItems)
      add(`more than ${schema.maxItems} items`);
    if (schema.items) {
      for (const [index, entry] of list.entries()) {
        if (errors.length >= MAX_ERRORS) break;
        errors.push(...validateAgainstSchema(entry, schema.items, `${at}[${index}]`));
      }
    }
  }
  if (schema.type === 'object') {
    const record = value as Record<string, unknown>;
    for (const name of schema.required ?? []) {
      if (!(name in record)) add(`missing required property "${name}"`);
    }
    for (const [name, child] of Object.entries(record)) {
      const childSchema = schema.properties?.[name];
      if (childSchema) {
        errors.push(...validateAgainstSchema(child, childSchema, `${at}.${name}`));
      } else if (schema.additionalProperties !== true) {
        add(`unexpected property "${name}"`);
      }
    }
  }
  return errors.slice(0, MAX_ERRORS);
}

export type StructuredParse =
  | { readonly ok: true; readonly value: unknown; readonly normalized: string }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Accepts the whole reply or exactly one fenced block; no "find the first brace" heuristics. */
export function parseStructuredReply(reply: string, schema: JsonSchemaLite): StructuredParse {
  if (Buffer.byteLength(reply) > MAX_STRUCTURED_OUTPUT_BYTES) {
    return { ok: false, errors: ['reply is too large'] };
  }
  const trimmed = reply.trim();
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/.exec(trimmed);
  const candidate = fenced ? (fenced[1] as string) : trimmed;
  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch {
    return { ok: false, errors: ['reply is not valid JSON (reply with ONLY a JSON document)'] };
  }
  const errors = validateAgainstSchema(value, schema);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value, normalized: JSON.stringify(value, null, 2) };
}

/** Prompt suffix describing the contract; the schema line is machine-readable for test providers. */
export function outputContractPrompt(spec: OutputSpec): string {
  if (spec.type === 'text') return '';
  const schema = schemaOf(spec) as JsonSchemaLite;
  return [
    `Output contract (FH_OUTPUT_CONTRACT:${spec.type}): reply with ONLY one JSON document, no prose, matching this schema.`,
    `FH_OUTPUT_SCHEMA:${JSON.stringify(schema)}`,
  ].join('\n');
}

export function schemaOf(spec: OutputSpec): JsonSchemaLite | undefined {
  if (spec.type === 'text') return undefined;
  if (spec.type === 'verdict') return VERDICT_SCHEMA;
  if (spec.type === 'changes') return CHANGES_SCHEMA;
  return spec.schema;
}

/** Minimal valid instance of a schema (used by the offline mock provider). */
export function sampleFromSchema(schema: JsonSchemaLite): unknown {
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(
        (schema.required ?? []).map((name) => [
          name,
          sampleFromSchema(schema.properties?.[name] as JsonSchemaLite),
        ]),
      );
    case 'array':
      return Array.from({ length: schema.minItems ?? 0 }, () =>
        schema.items ? sampleFromSchema(schema.items) : null,
      );
    case 'string':
      return 'x'.repeat(Math.max(schema.minLength ?? 1, 1));
    case 'number':
    case 'integer':
      return schema.minimum ?? 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
  }
}

/** Raised when a model reply violates its output contract after all permitted repairs. */
export class StructuredOutputError extends Error {
  readonly kind = 'malformed_output' as const;

  constructor(
    readonly errors: readonly string[],
    readonly repairs: number,
  ) {
    super(`structured output invalid after ${repairs} repair(s): ${errors.join('; ')}`);
    this.name = 'StructuredOutputError';
  }
}

export const MAX_CHANGE_FILES = 50;
export const MAX_CHANGE_FILE_BYTES = 200_000;

/** Contract a model must follow to propose file changes (`output: { type: changes }`). */
export const CHANGES_SCHEMA: JsonSchemaLite = parseSchemaLite({
  type: 'object',
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 2000 },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_CHANGE_FILES,
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 300 },
          content: { type: 'string', maxLength: MAX_CHANGE_FILE_BYTES },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'files'],
  additionalProperties: false,
});

/** Contract for one participant's position in a debate round. */
export function debateOpinionSchema(options: readonly string[]): JsonSchemaLite {
  return parseSchemaLite({
    type: 'object',
    properties: {
      position: { type: 'string', enum: [...options] },
      reasons: {
        type: 'array',
        minItems: 1,
        maxItems: 10,
        items: { type: 'string', minLength: 1, maxLength: 500 },
      },
      confidence: { type: 'integer', minimum: 0, maximum: 100 },
    },
    required: ['position', 'reasons'],
    additionalProperties: false,
  });
}
