"use client";

import {
  Bar,
  BarChart as RechartsBarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

// Define a generic type for chart data
interface ChartDataItem {
  [key: string]: string | number;
}

interface BarChartProps {
  data: ChartDataItem[];
  index: string;
  categories: string[];
  colors?: string[];
  valueFormatter?: (value: number) => string;
  className?: string;
  showLegend?: boolean;
  showXAxis?: boolean;
  showYAxis?: boolean;
  showGrid?: boolean;
  yAxisWidth?: number;
  layout?: "horizontal" | "vertical";
}

export function BarChart({
  data,
  index,
  categories,
  colors = ["#5057cc", "#189370", "#ffac4d", "#1b70c4", "#fa5f67"],
  valueFormatter = (value: number) => `${value}`,
  className,
  showLegend = true,
  showXAxis = true,
  showYAxis = true,
  showGrid = true,
  yAxisWidth = 55,
  layout = "horizontal",
}: BarChartProps) {
  return (
    <ResponsiveContainer width="100%" height="100%" className={className}>
      <RechartsBarChart
        data={data}
        layout={layout}
        margin={{ top: 10, right: 10, left: 10, bottom: 10 }}
      >
        {showGrid && (
          <CartesianGrid
            strokeDasharray="3 3"
            vertical={false}
            stroke="rgba(1, 5, 7, 0.08)"
          />
        )}

        {showXAxis && (
          <XAxis
            dataKey={index}
            axisLine={false}
            tickLine={false}
            tick={{ fill: "#57575b", fontSize: 12 }}
            dy={10}
            type={layout === "horizontal" ? "category" : "number"}
          />
        )}

        {showYAxis && (
          <YAxis
            tickFormatter={valueFormatter}
            axisLine={false}
            tickLine={false}
            tick={{ fill: "#57575b", fontSize: 12 }}
            width={yAxisWidth}
            type={layout === "horizontal" ? "number" : "category"}
          />
        )}

        <Tooltip
          formatter={(value: number) => [valueFormatter(value), ""]}
          labelFormatter={(value) => `${value}`}
          separator=""
          itemStyle={{ padding: "2px 0", color: "#141021" }}
          labelStyle={{ color: "#57575b" }}
          cursor={{ fill: "rgba(255, 255, 255, 0.6)" }}
          contentStyle={{
            backgroundColor: "white",
            borderRadius: "8px",
            border: "1px solid #e9e9ef",
            boxShadow: "0px 6px 6px -2px rgba(1, 5, 7, 0.08)",
            padding: "0.5rem 0.75rem",
          }}
        />

        {showLegend && (
          <Legend
            verticalAlign="top"
            height={36}
            iconType="circle"
            iconSize={8}
            formatter={(value) => (
              <span style={{ color: "#57575b", fontSize: "0.875rem" }}>
                {value}
              </span>
            )}
          />
        )}

        {categories.map((category, i) => (
          <Bar
            key={category}
            dataKey={category}
            fill={colors[i % colors.length]}
            fillOpacity={0.1}
            stroke={colors[i % colors.length]}
            strokeWidth={2}
            radius={[4, 4, 0, 0]}
            barSize={layout === "horizontal" ? 30 : 20}
            animationDuration={500}
          />
        ))}
      </RechartsBarChart>
    </ResponsiveContainer>
  );
}
