import importlib
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from langchain_core.messages import AIMessage, HumanMessage


class ChatNodeTest(unittest.IsolatedAsyncioTestCase):
    async def test_answers_when_every_trip_has_been_deleted(self):
        # ChatOpenAI needs a key to construct; no request is made with it.
        with patch.dict(os.environ, {"OPENAI_API_KEY": "sk-test"}):
            chat = importlib.import_module("src.chat")

        model = MagicMock()
        model.ainvoke = AsyncMock(return_value=AIMessage(content="Where to?"))
        state = {"messages": [HumanMessage(content="Hi")], "trips": []}

        with patch.object(chat, "llm") as llm:
            llm.bind_tools.return_value = model
            result = await chat.chat_node(state, {})

        self.assertEqual(result["messages"][0].content, "Where to?")
        system_message = model.ainvoke.await_args.args[0][0].content
        self.assertIn("Current trips: []", system_message)


if __name__ == "__main__":
    unittest.main()
