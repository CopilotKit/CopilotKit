import type { Node, Edge } from "reactflow";
import ReactFlow, { Position, MarkerType } from "reactflow";
import "reactflow/dist/style.css";
import { useGlobalState } from "@/lib/stages";
import { useMemo } from "react";
import type { CSSProperties } from "react";

// Inline styles: React Flow's own stylesheet is unlayered, so it outranks
// Tailwind utility classes on nodes and edges.
function nodeStyle(active: boolean): CSSProperties {
  return {
    width: 140,
    padding: "8px 10px",
    borderRadius: 8,
    fontFamily: "var(--ck-font-sans)",
    fontSize: 12,
    fontWeight: active ? 600 : 500,
    background: active ? "#010507" : "#ffffff",
    color: active ? "#ffffff" : "#57575b",
    border: `1px solid ${active ? "#010507" : "#dbdbe5"}`,
    boxShadow: active ? "0px 6px 6px -2px rgba(1, 5, 7, 0.08)" : "none",
  };
}

function edgeProps(active: boolean): Pick<Edge, "style" | "markerEnd"> {
  const color = active ? "#010507" : "#afafb7";
  return {
    style: { stroke: color, strokeWidth: active ? 2 : 1 },
    markerEnd: { type: MarkerType.ArrowClosed, color },
  };
}

export function StateVisualizer() {
  const { stage } = useGlobalState();

  const nodes: Node[] = useMemo(
    () => [
      {
        id: "getContactInfo",
        data: { label: "Contact Info" },
        position: { x: 250, y: 0 },
        style: nodeStyle(stage === "getContactInfo"),
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      },
      {
        id: "buildCar",
        data: { label: "Build Car" },
        position: { x: 250, y: 100 },
        style: nodeStyle(stage === "buildCar"),
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      },
      {
        id: "sellFinancing",
        data: { label: "Sell Financing" },
        position: { x: 250, y: 200 },
        style: nodeStyle(stage === "sellFinancing"),
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      },
      {
        id: "getPaymentInfo",
        data: { label: "Payment Info" },
        position: { x: 150, y: 300 },
        style: nodeStyle(stage === "getPaymentInfo"),
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      },
      {
        id: "getFinancingInfo",
        data: { label: "Financing Info" },
        position: { x: 350, y: 300 },
        style: nodeStyle(stage === "getFinancingInfo"),
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      },
      {
        id: "confirmOrder",
        data: { label: "Confirm Order" },
        position: { x: 250, y: 400 },
        style: nodeStyle(stage === "confirmOrder"),
        targetPosition: Position.Top,
      },
    ],
    [stage],
  );

  const edges: Edge[] = [
    {
      id: "getContactInfo-buildCar",
      source: "getContactInfo",
      target: "buildCar",
      ...edgeProps(stage === "getContactInfo"),
    },
    {
      id: "buildCar-sellFinancing",
      source: "buildCar",
      target: "sellFinancing",
      ...edgeProps(stage === "buildCar"),
    },
    {
      id: "sellFinancing-getPaymentInfo",
      source: "sellFinancing",
      target: "getPaymentInfo",
      type: "smoothstep",
      ...edgeProps(stage === "sellFinancing"),
    },
    {
      id: "sellFinancing-getFinancingInfo",
      source: "sellFinancing",
      target: "getFinancingInfo",
      type: "smoothstep",
      ...edgeProps(stage === "sellFinancing"),
    },
    {
      id: "getPaymentInfo-confirmOrder",
      source: "getPaymentInfo",
      target: "confirmOrder",
      type: "smoothstep",
      ...edgeProps(stage === "getPaymentInfo"),
    },
    {
      id: "getFinancingInfo-confirmOrder",
      source: "getFinancingInfo",
      target: "confirmOrder",
      type: "smoothstep",
      ...edgeProps(stage === "getFinancingInfo"),
    },
  ];

  return (
    <div className="h-full min-h-[360px] w-full">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        draggable={false}
        nodesDraggable={false}
        nodesConnectable={false}
        preventScrolling={true}
        panOnDrag={false}
      />
    </div>
  );
}
