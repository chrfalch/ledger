import { getBezierPath, Position as Side, type EdgeProps } from '@xyflow/react';

type Ports = Pick<EdgeProps, 'sourceX' | 'sourceY' | 'sourcePosition' | 'targetX' | 'targetY' | 'targetPosition'>;

// Leave a straight segment before the arrowhead, even on short connections.
export function dependencyCurve(
  { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition }: Ports,
  joinY: unknown,
  arrow = true,
) {
  const lead = arrow && targetPosition === Side.Top ? Math.min(12, Math.max(0, (targetY - sourceY) / 3)) : 0;
  // For a join, clear the tallest sibling before bending toward the next row.
  const turn = typeof joinY === 'number' && sourcePosition === Side.Bottom
    ? Math.max(sourceY, Math.min(targetY - 32, joinY)) : sourceY;
  const [curve] = getBezierPath({ sourceX, sourceY: turn, sourcePosition, targetX, targetY: targetY - lead, targetPosition });
  const start = turn > sourceY ? `M${sourceX},${sourceY} V${turn} ` : '';
  return start + curve + (lead ? ' V' + targetY : '');
}
