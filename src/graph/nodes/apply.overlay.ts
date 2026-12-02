import type { GraphState } from '../graph.ts';
import type { ImageAnnotatorService } from '../../services/image.annotator.ts';
import { box2dToBounds, ellipseFromBounds, sanitizeBox2d } from '../../services/geometry.ts';
import type { DetectedVessel } from './llm.response.ts';

type OverlayDependencies = {
  imageAnnotatorService: Pick<ImageAnnotatorService, 'annotateFromCoordinates'>;
};

type CoordinatesPayload = {
  vascular_structures?: DetectedVessel[];
};

export function applyOverlay(dependencies: OverlayDependencies) {
  return async (state: GraphState): Promise<Partial<GraphState>> => {
    const parsed = JSON.parse(state.llmResponse) as CoordinatesPayload;
    const { imageWidth: width, imageHeight: height } = state;

    // box_2d (0-1000) -> pixels; o contorno desenhado e a elipse inscrita na caixa.
    const vessels = (parsed.vascular_structures ?? []).flatMap((vessel) => {
      const box = sanitizeBox2d(vessel.box_2d);
      if (!box) return [];
      const bounds = box2dToBounds(box, width, height);
      return [{
        ...vessel,
        bbox_px: [bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY].map(Math.round),
        contour_points: ellipseFromBounds(bounds),
      }];
    });

    const annotatedImageBase64 = await dependencies.imageAnnotatorService.annotateFromCoordinates(
      state.imageBase64,
      { vascular_structures: vessels, tumor_boundaries: [] },
    );

    return {
      llmResponse: JSON.stringify({
        ...parsed,
        // JSON salvo: box_2d normalizado + bbox_px [x, y, w, h] em pixels da imagem original.
        vascular_structures: vessels.map(({ contour_points: _contour, ...vessel }) => vessel),
        annotated_image_base64: annotatedImageBase64,
      }),
    };
  };
}
