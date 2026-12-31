import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { useVertexImport } from '../src/features/oauth/hooks/useVertexImport';
import { renderInSelectedSource } from './helpers/selectedSource';

test('rejecting B.txt clears A.json, so the import has no file to send', () => {
  const json = new File(['{}'], 'A.json');
  let hook!: ReturnType<typeof useVertexImport>;
  let step = 0;
  function Harness() {
    hook = useVertexImport({ isFocused: () => true, onCredentialAdded: () => {} });
    if (step++ === 0) {
      hook.setLocation('us-central1');
      hook.pickFile(json);
    } else if (step === 2) {
      expect(hook.vertex.file).toBe(json);
      hook.pickFile(new File([''], 'B.txt'));
    }
    return null;
  }
  renderInSelectedSource(createElement(Harness));
  expect(hook.vertex.error).toBeTruthy();
  expect(hook.vertex.file).toBeUndefined();
  expect(hook.vertex.location).toBe('us-central1');
});
