"use client";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { useAgentContext, useRenderTool } from "@copilotkit/react-core/v2";
import { z } from "zod";
import { AreaChart } from "./ui/area-chart";
import { BarChart } from "./ui/bar-chart";
import { DonutChart } from "./ui/pie-chart";
import { SearchResults } from "./generative-ui/SearchResults";
import {
  salesData,
  productData,
  categoryData,
  regionalData,
  demographicsData,
  calculateTotalRevenue,
  calculateTotalProfit,
  calculateTotalCustomers,
  calculateConversionRate,
  calculateAverageOrderValue,
  calculateProfitMargin,
} from "../data/dashboard-data";

export function Dashboard() {
  // Calculate metrics
  const totalRevenue = calculateTotalRevenue();
  const totalProfit = calculateTotalProfit();
  const totalCustomers = calculateTotalCustomers();
  const conversionRate = calculateConversionRate();
  const averageOrderValue = calculateAverageOrderValue();
  const profitMargin = calculateProfitMargin();

  // Make data available to the Copilot
  useAgentContext({
    description:
      "Dashboard data including sales trends, product performance, and category distribution",
    value: {
      salesData,
      productData,
      categoryData,
      regionalData,
      demographicsData,
      metrics: {
        totalRevenue,
        totalProfit,
        totalCustomers,
        conversionRate,
        averageOrderValue,
        profitMargin,
      },
    },
  });

  // Render the server-side search tool in the chat. The query is undefined
  // while the model streams it; the row says "Searching the web…" until then.
  useRenderTool({
    name: "searchInternet",
    parameters: z.object({
      query: z.string().describe("The query to search the internet for."),
    }),
    render: ({ parameters, result }) => (
      <SearchResults query={parameters.query || undefined} result={result} />
    ),
  });

  // Color palettes for different charts
  const colors = {
    salesOverview: ["#5057cc", "#189370", "#fa5f67"], // Lilac, mint, red (docs --chart-1, -2, -5)
    productPerformance: ["#5057cc", "#757cf2", "#bec2ff"], // Lilac family, as the sales line
    categories: ["#5057cc", "#1b70c4", "#189370", "#ffac4d", "#afafb7"], // Docs chart colours, then grey
    regional: ["#11785b", "#189370", "#4fd1a8", "#85ecce", "#dafbf1"], // Mint spectrum
    demographics: ["#1b70c4", "#3d92e8", "#54a4f2", "#8dc1f1", "#c6e0f8"], // Signal blue spectrum
  };

  const metrics = [
    { label: "Total Revenue", value: `$${totalRevenue.toLocaleString()}` },
    { label: "Total Profit", value: `$${totalProfit.toLocaleString()}` },
    { label: "Customers", value: totalCustomers.toLocaleString() },
    { label: "Conversion Rate", value: conversionRate },
    { label: "Avg Order Value", value: `$${averageOrderValue}` },
    { label: "Profit Margin", value: profitMargin },
  ];

  return (
    <div className="grid w-full grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-4">
      {/* Key Metrics */}
      <dl className="col-span-1 grid grid-cols-2 gap-2 sm:grid-cols-3 md:col-span-2 lg:col-span-4 lg:grid-cols-6">
        {metrics.map((metric) => (
          <div key={metric.label} className="ck-card min-w-0 p-4">
            <dt className="truncate text-xs font-medium text-[var(--ck-text-secondary)]">
              {metric.label}
            </dt>
            <dd className="mt-1 truncate text-xl font-semibold tabular-nums text-[var(--ck-text-primary)]">
              {metric.value}
            </dd>
          </div>
        ))}
      </dl>

      {/* Charts */}
      <Card className="col-span-1 md:col-span-2 lg:col-span-4">
        <CardHeader>
          <CardTitle>Sales Overview</CardTitle>
          <CardDescription>Monthly sales and profit data</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-60">
            <AreaChart
              data={salesData}
              index="date"
              categories={["Sales", "Profit", "Expenses"]}
              colors={colors.salesOverview}
              valueFormatter={(value) => `$${value.toLocaleString()}`}
              showLegend={true}
              showGrid={true}
              showXAxis={true}
              showYAxis={true}
            />
          </div>
        </CardContent>
      </Card>

      <Card className="col-span-1 md:col-span-1 lg:col-span-2">
        <CardHeader>
          <CardTitle>Product Performance</CardTitle>
          <CardDescription>Top selling products</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-60">
            <BarChart
              data={productData}
              index="name"
              categories={["sales"]}
              colors={colors.productPerformance}
              valueFormatter={(value) => `$${value.toLocaleString()}`}
              showLegend={false}
              showGrid={true}
              layout="horizontal"
            />
          </div>
        </CardContent>
      </Card>

      <Card className="col-span-1 md:col-span-1 lg:col-span-2">
        <CardHeader>
          <CardTitle>Sales by Category</CardTitle>
          <CardDescription>Distribution across categories</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-60">
            <DonutChart
              data={categoryData}
              category="value"
              index="name"
              valueFormatter={(value) => `${value}%`}
              colors={colors.categories}
              centerText="Categories"
              paddingAngle={0}
              showLabel={false}
              showLegend={true}
              innerRadius={45}
              outerRadius="90%"
            />
          </div>
        </CardContent>
      </Card>

      <Card className="col-span-1 md:col-span-1 lg:col-span-2">
        <CardHeader>
          <CardTitle>Regional Sales</CardTitle>
          <CardDescription>Sales by geographic region</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-60">
            <BarChart
              data={regionalData}
              index="region"
              categories={["sales"]}
              colors={colors.regional}
              valueFormatter={(value) => `$${value.toLocaleString()}`}
              showLegend={false}
              showGrid={true}
              layout="horizontal"
            />
          </div>
        </CardContent>
      </Card>

      <Card className="col-span-1 md:col-span-1 lg:col-span-2">
        <CardHeader>
          <CardTitle>Customer Demographics</CardTitle>
          <CardDescription>Spending by age group</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-60">
            <BarChart
              data={demographicsData}
              index="ageGroup"
              categories={["spending"]}
              colors={colors.demographics}
              valueFormatter={(value) => `$${value}`}
              showLegend={false}
              showGrid={true}
              layout="horizontal"
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
