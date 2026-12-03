import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import type { Place } from "../lib/types";
import { PlaceCard } from "./PlaceCard";

const place: Place = {
  id: "castle",
  name: "Castelo de São Jorge",
  address: "R. de Santa Cruz do Castelo, Lisboa",
  latitude: 38.7139,
  longitude: -9.1335,
  rating: 4.6,
  description: null,
};

test("shows the rating and address a search returned", () => {
  const markup = renderToStaticMarkup(
    <PlaceCard place={place} shouldShowCheckbox={false} />,
  );

  expect(markup).toContain("Rated 4.6 out of 5");
  expect(markup).toContain(place.address);
});

test("shows no stars or address for a place that was not looked up", () => {
  const markup = renderToStaticMarkup(
    <PlaceCard
      place={{ ...place, rating: 0, address: "" }}
      shouldShowCheckbox={false}
    />,
  );

  expect(markup).toContain(place.name);
  expect(markup).not.toContain("Rated");
  expect(markup).not.toContain("No rating");
  expect(markup).not.toContain("lucide-map-pin");
});
