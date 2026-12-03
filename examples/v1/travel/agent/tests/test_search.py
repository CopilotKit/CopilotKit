import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from langchain_core.messages import AIMessage

TEST_API_KEY = "AIza" + ("a" * 35)

from src.search import search_node


class SearchNodeTest(unittest.IsolatedAsyncioTestCase):
    async def test_replaces_stale_progress_before_tracking_current_queries(self):
        message = AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "search_for_places",
                    "args": {"queries": ["parks", "museums"]},
                    "id": "search-call",
                    "type": "tool_call",
                }
            ],
        )
        state = {
            "messages": [message],
            "search_progress": [
                {"query": "stale search", "results": [], "done": False}
            ],
        }
        emitted_progress = []

        async def capture_progress(_, emitted_state):
            emitted_progress.append(
                [dict(progress) for progress in emitted_state["search_progress"]]
            )

        with (
            patch("src.search._search_places", new_callable=AsyncMock, return_value=[]),
            patch(
                "src.search.copilotkit_emit_state",
                new_callable=AsyncMock,
                side_effect=capture_progress,
            ),
        ):
            await search_node(state, {})

        self.assertEqual(
            emitted_progress,
            [
                [
                    {"query": "parks", "results": [], "done": False},
                    {"query": "museums", "results": [], "done": False},
                ],
                [
                    {"query": "parks", "results": [], "done": True},
                    {"query": "museums", "results": [], "done": False},
                ],
                [
                    {"query": "parks", "results": [], "done": True},
                    {"query": "museums", "results": [], "done": True},
                ],
                [],
            ],
        )

    async def test_awaits_places_api_request(self):
        response = MagicMock()
        response.json.return_value = {"places": []}

        client = MagicMock()
        client.post = AsyncMock(return_value=response)
        client_context = MagicMock()
        client_context.__aenter__ = AsyncMock(return_value=client)
        client_context.__aexit__ = AsyncMock(return_value=None)

        message = AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "search_for_places",
                    "args": {"queries": ["parks in San Francisco"]},
                    "id": "search-call",
                    "type": "tool_call",
                }
            ],
        )
        state = {"messages": [message], "search_progress": []}

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context) as async_client,
            patch(
                "httpx.post",
                side_effect=AssertionError(
                    "Places requests must not block the event loop"
                ),
            ),
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
        ):
            await search_node(state, {})

        async_client.assert_called_once_with()
        client.post.assert_awaited_once()

    async def test_uses_places_api_new_and_maps_optional_fields(self):
        response = MagicMock()
        response.json.return_value = {
            "places": [
                {
                    "id": "full-place",
                    "displayName": {"text": "Golden Gate Park"},
                    "formattedAddress": "San Francisco, CA, USA",
                    "location": {"latitude": 37.7694, "longitude": -122.4862},
                    "rating": 4.8,
                },
                {"id": "minimal-place"},
            ]
        }

        message = AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "search_for_places",
                    "args": {"queries": ["parks in San Francisco"]},
                    "id": "search-call",
                    "type": "tool_call",
                }
            ],
        )
        state = {"messages": [message], "search_progress": []}

        client = MagicMock()
        client.post = AsyncMock(return_value=response)
        client_context = MagicMock()
        client_context.__aenter__ = AsyncMock(return_value=client)
        client_context.__aexit__ = AsyncMock(return_value=None)

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch("src.search.gmaps", create=True) as legacy_client,
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
        ):
            legacy_client.places.return_value = {"results": []}
            result = await search_node(state, {})

        client.post.assert_awaited_once_with(
            "https://places.googleapis.com/v1/places:searchText",
            json={"textQuery": "parks in San Francisco"},
            headers={
                "X-Goog-Api-Key": TEST_API_KEY,
                "X-Goog-FieldMask": (
                    "places.id,places.displayName,places.formattedAddress,"
                    "places.location,places.rating"
                ),
            },
            timeout=10.0,
        )
        response.raise_for_status.assert_called_once_with()
        legacy_client.places.assert_not_called()

        content = result["messages"][-1].content
        places = json.loads(
            content.removeprefix("Added the following search results: ")
        )
        self.assertEqual(
            places,
            [
                {
                    "id": "full-place",
                    "name": "Golden Gate Park",
                    "address": "San Francisco, CA, USA",
                    "latitude": 37.7694,
                    "longitude": -122.4862,
                    "rating": 4.8,
                },
                {
                    "id": "minimal-place",
                    "name": "",
                    "address": "",
                    "latitude": 0,
                    "longitude": 0,
                    "rating": 0,
                },
            ],
        )

    async def test_missing_api_key_answers_the_tool_call_with_the_reason(self):
        message = AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "search_for_places",
                    "args": {"queries": ["coffee in Paris", "bakeries in Paris"]},
                    "id": "search-call",
                    "type": "tool_call",
                }
            ],
        )
        state = {"messages": [message], "search_progress": []}
        environment = {
            key: value
            for key, value in os.environ.items()
            if key != "GOOGLE_MAPS_API_KEY"
        }
        emitted_progress = []

        async def capture_progress(_, emitted_state):
            emitted_progress.append(list(emitted_state["search_progress"]))

        with (
            patch.dict(os.environ, environment, clear=True),
            patch(
                "src.search.copilotkit_emit_state",
                new_callable=AsyncMock,
                side_effect=capture_progress,
            ),
        ):
            result = await search_node(state, {})

        tool_message = result["messages"][-1]
        self.assertEqual(tool_message.tool_call_id, "search-call")
        self.assertTrue(
            tool_message.content.startswith(
                "Place search failed: GOOGLE_MAPS_API_KEY is not set"
            )
        )
        self.assertEqual(emitted_progress[-1], [])

    async def test_places_api_error_status_answers_the_tool_call(self):
        request = httpx.Request("POST", "https://places.googleapis.com")
        response = MagicMock()
        response.raise_for_status.side_effect = httpx.HTTPStatusError(
            "denied", request=request, response=httpx.Response(403, request=request)
        )
        client = MagicMock()
        client.post = AsyncMock(return_value=response)
        client_context = MagicMock()
        client_context.__aenter__ = AsyncMock(return_value=client)
        client_context.__aexit__ = AsyncMock(return_value=None)
        message = AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "search_for_places",
                    "args": {"queries": ["parks in Lisbon"]},
                    "id": "search-call",
                    "type": "tool_call",
                }
            ],
        )
        state = {"messages": [message], "search_progress": []}

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
        ):
            result = await search_node(state, {})

        self.assertTrue(
            result["messages"][-1].content.startswith(
                "Place search failed: the Places API answered 403"
            )
        )

    async def test_places_api_error_body_names_googles_reason_and_stops(self):
        request = httpx.Request("POST", "https://places.googleapis.com")
        error_response = httpx.Response(
            403,
            request=request,
            json={
                "error": {
                    "code": 403,
                    "message": f"Requests from key {TEST_API_KEY} are blocked.",
                    "status": "PERMISSION_DENIED",
                }
            },
        )
        response = MagicMock()
        response.raise_for_status.side_effect = httpx.HTTPStatusError(
            "denied", request=request, response=error_response
        )
        client, client_context = _client(AsyncMock(return_value=response))

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
            self.assertLogs("src.search", "WARNING"),
        ):
            result = await search_node(
                _search_state(["parks in Lisbon", "museums in Lisbon"]), {}
            )

        content = result["messages"][-1].content
        self.assertTrue(
            content.startswith(
                "Place search failed: the Places API answered 403 (PERMISSION_DENIED:"
                " Requests from key [redacted] are blocked). No places were found."
            ),
            content,
        )
        self.assertNotIn(TEST_API_KEY, content)
        self.assertIn("do not call search_for_places again", content)
        # A rejected key fails every query, so the second one is not tried.
        client.post.assert_awaited_once()

    async def test_invalid_key_answered_with_400_stops_searching(self):
        request = httpx.Request("POST", "https://places.googleapis.com")
        error_response = httpx.Response(
            400,
            request=request,
            json={
                "error": {
                    "code": 400,
                    "message": "API key not valid. Please pass a valid API key.",
                    "status": "INVALID_ARGUMENT",
                    "details": [{"reason": "API_KEY_INVALID"}],
                }
            },
        )
        response = MagicMock()
        response.raise_for_status.side_effect = httpx.HTTPStatusError(
            "invalid", request=request, response=error_response
        )
        client, client_context = _client(AsyncMock(return_value=response))

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
            self.assertLogs("src.search", "WARNING"),
        ):
            result = await search_node(_search_state(["parks", "museums"]), {})

        content = result["messages"][-1].content
        self.assertIn(
            "the Places API answered 400 (INVALID_ARGUMENT: API key not valid."
            " Please pass a valid API key)",
            content,
        )
        self.assertIn("do not call search_for_places again", content)
        client.post.assert_awaited_once()

    async def test_network_errors_answer_the_tool_call_without_ending_search(self):
        for error in (
            httpx.ConnectError("connection refused"),
            httpx.ReadTimeout("timed out"),
            httpx.HTTPError("something else"),
        ):
            with self.subTest(error=type(error).__name__):
                client, client_context = _client(AsyncMock(side_effect=error))

                with (
                    patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
                    patch("httpx.AsyncClient", return_value=client_context),
                    patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
                    self.assertLogs("src.search", "WARNING") as logs,
                ):
                    result = await search_node(_search_state(["parks in Lisbon"]), {})

                content = result["messages"][-1].content
                self.assertEqual(
                    content,
                    "Place search failed: 'parks in Lisbon': the Places API could"
                    f" not be reached ({type(error).__name__}). No places were"
                    " found. Tell the user the place search failed and why.",
                )
                # A network error may clear up, so later turns may search again.
                self.assertNotIn("do not call", content)
                self.assertIn("parks in Lisbon", logs.output[0])

    async def test_a_failed_query_keeps_the_places_other_queries_found(self):
        def places_response(place_id):
            response = MagicMock()
            response.json.return_value = {
                "places": [{"id": place_id, "displayName": {"text": place_id}}]
            }
            return response

        client, client_context = _client(
            AsyncMock(
                side_effect=[
                    places_response("park"),
                    httpx.ConnectError("connection reset"),
                    places_response("cafe"),
                ]
            )
        )
        emitted_progress = []

        async def capture_progress(_, emitted_state):
            emitted_progress.append(
                [dict(progress) for progress in emitted_state["search_progress"]]
            )

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch(
                "src.search.copilotkit_emit_state",
                new_callable=AsyncMock,
                side_effect=capture_progress,
            ),
            self.assertLogs("src.search", "WARNING"),
        ):
            result = await search_node(_search_state(["parks", "museums", "cafes"]), {})

        self.assertEqual(client.post.await_count, 3)
        note, results = result["messages"][-1].content.split("\n")
        self.assertEqual(
            note,
            "Some searches failed: 'museums': the Places API could not be"
            " reached (ConnectError)",
        )
        places = json.loads(
            results.removeprefix("Added the following search results: ")
        )
        self.assertEqual([place["id"] for place in places], ["park", "cafe"])
        self.assertEqual(
            emitted_progress[-2],
            [
                {"query": "parks", "results": [], "done": True},
                {"query": "museums", "results": [], "done": True, "failed": True},
                {"query": "cafes", "results": [], "done": True},
            ],
        )

    async def test_a_response_that_is_not_json_answers_the_tool_call(self):
        response = MagicMock()
        response.json.side_effect = json.JSONDecodeError("Expecting value", "<html>", 0)
        client, client_context = _client(AsyncMock(return_value=response))

        with (
            patch.dict(os.environ, {"GOOGLE_MAPS_API_KEY": TEST_API_KEY}),
            patch("httpx.AsyncClient", return_value=client_context),
            patch("src.search.copilotkit_emit_state", new_callable=AsyncMock),
            self.assertLogs("src.search", "WARNING"),
        ):
            result = await search_node(_search_state(["parks"]), {})

        self.assertTrue(
            result["messages"][-1].content.startswith(
                "Place search failed: 'parks': the Places API sent a response"
                " that is not JSON. No places were found."
            )
        )


def _client(post):
    """An httpx.AsyncClient stand-in whose post is the given mock."""
    client = MagicMock()
    client.post = post
    client_context = MagicMock()
    client_context.__aenter__ = AsyncMock(return_value=client)
    client_context.__aexit__ = AsyncMock(return_value=None)
    return client, client_context


def _search_state(queries):
    """Agent state whose last message asks to search for the given queries."""
    message = AIMessage(
        content="",
        tool_calls=[
            {
                "name": "search_for_places",
                "args": {"queries": queries},
                "id": "search-call",
                "type": "tool_call",
            }
        ],
    )
    return {"messages": [message], "search_progress": []}


if __name__ == "__main__":
    unittest.main()
