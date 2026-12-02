import assert from 'node:assert/strict';
import test from 'node:test';
import {
  box2dToBounds,
  boundsToBox2d,
  canonicalVesselLabel,
  sanitizeBox2d,
  simplifyPolygon,
} from '../src/services/geometry.ts';
import { computeTiles, mergeDetections } from '../src/graph/nodes/llm.response.ts';

test('box_2d ida e volta entre pixels e 0-1000', () => {
  const bounds = { minX: 193.4, minY: 91.7, maxX: 967, maxY: 458.5 };
  const box = boundsToBox2d(bounds, 1934, 917);
  assert.deepEqual(box, [100, 100, 500, 500]);
  const back = box2dToBounds(box, 1934, 917);
  assert.ok(Math.abs(back.minX - 193.4) < 1 && Math.abs(back.maxY - 458.5) < 1);
});

test('sanitizeBox2d corrige ordem, recorta faixa e rejeita caixa degenerada', () => {
  assert.deepEqual(sanitizeBox2d([300, 400, 100, 200]), [100, 200, 300, 400]);
  assert.deepEqual(sanitizeBox2d([-5, 0, 1200, 50]), [0, 0, 1000, 50]);
  assert.equal(sanitizeBox2d([10, 10, 10, 50]), null);
  assert.equal(sanitizeBox2d([1, 2, 3]), null);
});

test('rotulos sao normalizados para as classes do dataset', () => {
  assert.equal(canonicalVesselLabel(' Not dilated vessel '), 'not dilated vessel');
  assert.equal(canonicalVesselLabel('intermediately dilated vessel'), 'Intermediately dilated vessel');
  assert.equal(canonicalVesselLabel('Highly dilated vessel'), 'highly dilated vessel');
  assert.equal(canonicalVesselLabel('CCL21+'), null);
});

test('simplifyPolygon limita o numero de vertices preservando a forma', () => {
  const circle = Array.from({ length: 200 }, (_, i) => ({
    x: 100 + 50 * Math.cos((i / 200) * Math.PI * 2),
    y: 100 + 50 * Math.sin((i / 200) * Math.PI * 2),
  }));
  const simplified = simplifyPolygon(circle, 16);
  assert.ok(simplified.length <= 16 && simplified.length >= 3);
});

test('tiles cobrem a imagem inteira com sobreposicao', () => {
  const tiles = computeTiles(1934, 917, 2, 1, 0.12);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].left, 0);
  assert.equal(tiles[1].left + tiles[1].width, 1934);
  assert.ok(tiles[0].left + tiles[0].width > tiles[1].left, 'ha sobreposicao');
  assert.deepEqual(computeTiles(1934, 917, 1, 1, 0.12), [{ left: 0, top: 0, width: 1934, height: 917, column: 0, row: 0 }]);
});

test('mergeDetections remove o mesmo vaso visto em dois tiles', () => {
  const merged = mergeDetections([
    { label: 'not dilated vessel', confidence: 0.6, box_2d: [0, 0, 0, 0], bounds: { minX: 950, minY: 100, maxX: 1000, maxY: 150 } },
    { label: 'not dilated vessel', confidence: 0.9, box_2d: [0, 0, 0, 0], bounds: { minX: 940, minY: 100, maxX: 1010, maxY: 150 } },
    { label: 'highly dilated vessel', confidence: 0.7, box_2d: [0, 0, 0, 0], bounds: { minX: 10, minY: 10, maxX: 60, maxY: 60 } },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].confidence, 0.9);
  assert.deepEqual(merged.map((vessel) => vessel.id), [1, 2]);
});
