import importlib
import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.graph import END

# ChatOpenAI needs a key to construct; no request is made with it.
with patch.dict(os.environ, {"OPENAI_API_KEY": "sk-test"}):
    agent = importlib.import_module("src.agent")
    chat = importlib.import_module("src.chat")

LISBON = {
    "id": "3",
    "name": "Weekend in Lisbon",
    "center_latitude": 38.72,
    "center_longitude": -9.14,
    "zoom": 13,
    "places": [
        {
            "id": "castle",
            "name": "Castelo de São Jorge",
            "address": "",
            "latitude": 38.71,
            "longitude": -9.13,
            "rating": 0,
            "description": None,
        }
    ],
}


def review_call(name, args, call_id="review-call"):
    return AIMessage(
        content="",
        tool_calls=[{"name": name, "args": args, "id": call_id, "type": "tool_call"}],
    )


class RouteTest(unittest.TestCase):
    def test_a_review_tool_call_ends_the_run_for_the_browser(self):
        for name in ("add_trips", "update_trips", "delete_trips"):
            with self.subTest(name=name):
                state = {
                    "messages": [HumanMessage(content="hi"), review_call(name, {})]
                }
                self.assertEqual(agent.route(state), END)

    def test_the_answer_to_a_review_card_applies_the_change(self):
        state = {
            "messages": [
                HumanMessage(content="hi"),
                review_call("add_trips", {"trips": [LISBON]}),
                ToolMessage(content="SEND", tool_call_id="review-call"),
            ]
        }
        self.assertEqual(agent.route_start(state), "perform_trips_node")

    def test_anything_else_starts_at_the_chat_node(self):
        histories = {
            "a new message": [HumanMessage(content="hi")],
            "a message after an unanswered card": [
                review_call("delete_trips", {"trip_ids": ["1"]}),
                ToolMessage(
                    content="Error: Human-in-the-loop interaction aborted",
                    tool_call_id="review-call",
                ),
                HumanMessage(content="never mind"),
            ],
            "another tool's result": [
                review_call("select_trip", {"trip_id": "1"}),
                ToolMessage(content="Trip selected.", tool_call_id="review-call"),
            ],
            "a result for another call": [
                review_call("add_trips", {"trips": [LISBON]}),
                ToolMessage(content="SEND", tool_call_id="some-other-call"),
            ],
        }
        for case, messages in histories.items():
            with self.subTest(case=case):
                self.assertEqual(agent.route_start({"messages": messages}), "chat_node")


class ReviewRoundTripTest(unittest.IsolatedAsyncioTestCase):
    async def test_approving_add_trips_adds_the_trip(self):
        """The browser sends the approval as a new run that ends with the tool result."""
        model = MagicMock()
        model.ainvoke = AsyncMock(return_value=AIMessage(content="Enjoy Lisbon."))
        state = {
            "trips": [],
            "selected_trip_id": None,
            "messages": [
                HumanMessage(content="Plan a weekend in Lisbon", id="user"),
                review_call("add_trips", {"trips": [LISBON]}),
                ToolMessage(
                    content=json.dumps(
                        {"operation": "select", "selections": [{"tripId": "3"}]}
                    ),
                    tool_call_id="review-call",
                ),
            ],
        }

        with (
            patch.object(chat, "llm") as llm,
            patch("src.trips.adispatch_custom_event", new_callable=AsyncMock),
        ):
            llm.bind_tools.return_value = model
            result = await agent.graph.ainvoke(
                state, {"configurable": {"thread_id": "review-round-trip"}}
            )

        self.assertEqual([trip["id"] for trip in result["trips"]], ["3"])
        self.assertEqual(result["selected_trip_id"], "3")
        self.assertIn(
            "Successfully added the trip(s)!",
            [message.content for message in result["messages"]],
        )


if __name__ == "__main__":
    unittest.main()
