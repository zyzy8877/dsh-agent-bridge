import test from 'node:test';
import assert from 'node:assert/strict';
import { createReceipt } from '../src/producer.mjs';
import { terminalReceipt } from '../src/terminal.mjs';
import { exportReceipt } from '../src/exporter.mjs';
test('生产者采用amountMinor字段', () => assert.deepEqual(createReceipt(125, 'USD'), { amountMinor: 125, currency: 'USD' }));
test('终端调用方仍能输出金额', () => assert.equal(terminalReceipt(125, 'USD'), 'USD 125'));
test('导出调用方保持既有格式', () => assert.deepEqual(exportReceipt(125, 'USD'), { minorUnits: 125, currencyCode: 'USD' }));
test('零金额不被当成空值', () => assert.equal(terminalReceipt(0, 'USD'), 'USD 0'));
