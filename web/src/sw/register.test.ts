import { describe, expect, it, vi } from 'vitest';
import { registerWorker } from './register';

const win = () => ({ addEventListener: (_: 'load', fn: () => void) => fn() }); // load has already happened

describe('registerWorker', () => {
  it('registers /sw.js in production', () => {
    const register = vi.fn().mockResolvedValue({});
    registerWorker(true, { serviceWorker: { register } }, win());
    expect(register).toHaveBeenCalledWith('/sw.js');
  });
  it('does nothing outside production', () => {
    const register = vi.fn();
    const addEventListener = vi.fn();
    registerWorker(false, { serviceWorker: { register } }, { addEventListener });
    expect(register).not.toHaveBeenCalled();
    expect(addEventListener).not.toHaveBeenCalled();
  });
  it('does not throw without serviceWorker in navigator', () => {
    expect(() => registerWorker(true, {}, win())).not.toThrow();
  });
  it('does not throw when reading navigator.serviceWorker throws', () => {
    const nav = {
      get serviceWorker(): never {
        throw new Error('blocked');
      },
    };
    const warn = vi.fn();
    expect(() => registerWorker(true, nav, win(), warn)).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
  });
  it('only warns when registration rejects', async () => {
    const warn = vi.fn();
    registerWorker(true, { serviceWorker: { register: () => Promise.reject(new Error('no')) } }, win(), warn);
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalledOnce();
  });
});
