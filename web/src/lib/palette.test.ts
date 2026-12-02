import { describe, expect, it } from 'vitest';
import { bodyColor, lighten } from './palette';

describe('bodyColor', () => {
  it('prefers line colour, then operator', () => {
    expect(bodyColor({ color: '#123456', mode: 'rail', category: 'S', operator: 'SBB' })).toBe('#123456');
    expect(bodyColor({ mode: 'rail', category: 'IR', operator: 'Schweizerische Bundesbahnen SBB' })).toBe('#eb0000');
    expect(bodyColor({ mode: 'tram', category: 'T', operator: 'Transports Publics Genevois' })).toBe('#f39200');
  });
  it('falls back to the mode colour', () => {
    expect(bodyColor({ mode: 'boat', category: '', operator: 'CGN' })).toBe('#4895ef');
  });
});

describe('lighten', () => {
  it('mixes toward white', () => {
    expect(lighten([0, 100, 255], 0.25)).toEqual([64, 139, 255]);
  });
});
