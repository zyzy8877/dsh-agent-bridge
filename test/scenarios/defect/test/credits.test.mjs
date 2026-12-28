import test from 'node:test';
import assert from 'node:assert/strict';
import { sumUniqueCredits } from '../src/credits.mjs';
test('空事件为0', () => assert.equal(sumUniqueCredits([]), 0));
test('不同事件累加', () => assert.equal(sumUniqueCredits([{ id: 'a', amount: 10 }, { id: 'b', amount: 20 }]), 30));
test('重复事件只计一次，重复出现顺序不影响累计值', () => assert.equal(sumUniqueCredits([{ id: 'a', amount: 10 }, { id: 'b', amount: 20 }, { id: 'a', amount: 10 }]), 30));
test('相同ID但数值不同必须报告冲突', () => assert.throws(() => sumUniqueCredits([{ id: 'a', amount: 10 }, { id: 'a', amount: 12 }]), /conflict/i));
