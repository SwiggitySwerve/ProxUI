import { expect, test } from 'bun:test';
import { useAuthStore } from '@/stores/useAuthStore';
import { useNotificationStore } from '@/stores/useNotificationStore';

test('logout discards the old session’s notifications and pending confirmation', () => {
  const memory = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
    },
  });
  try {
    const ui = useNotificationStore.getState();
    ui.showNotification('fixture.json failed', 'error');
    ui.showConfirmation({ message: 'Delete fixture.json?', onConfirm: () => {} });
    useAuthStore.getState().logout();
    expect(useNotificationStore.getState().notifications).toEqual([]);
    expect(useNotificationStore.getState().confirmation.isOpen).toBe(false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
