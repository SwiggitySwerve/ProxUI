import { expect, test } from 'bun:test';
import { getModelAliasDraftSignature } from '../src/features/authFiles/oauthEditorState';
import {
  normalizeOauthModelAlias,
  serializeOauthModelAliases,
} from '../src/services/api/authFiles';

test('an alias keeps its Vertex endpoint override and catalog label through read and write', () => {
  const row = { name: 'model', alias: 'before', openapi: false, 'display-name': 'Friendly' };
  const { vertex } = normalizeOauthModelAlias({ vertex: [row] });
  expect(serializeOauthModelAliases(vertex.map((entry) => ({ ...entry, alias: 'after' })))).toEqual(
    [{ ...row, alias: 'after' }]
  );
  // Nothing on the page edits them, so they do not make a draft dirty.
  expect(getModelAliasDraftSignature(vertex)).toContain('before');
});
