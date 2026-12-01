import { registerRootComponent } from "expo";
import React, { useEffect, useRef, useState } from "react";
import { View, Text, Pressable, ScrollView } from "react-native";
import {
  CopilotKitProvider,
  useAgentRunHistory,
} from "@copilotkit/react-native/headless";
const origin = "http://127.0.0.1:15194";
function inspector(stage, fields = {}) {
  return fetch(origin + "/proof", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stage, ...fields }),
  }).catch(() => {});
}
function Saved({ thread, change }) {
  const h = useAgentRunHistory({ threadId: thread });
  const seen = useRef(new Set());
  const [success, setSuccess] = useState(false);
  const ids = h.messages.map((m) => m.id).join(",");
  const record = (s, fn) => {
    if (!seen.current.has(s)) {
      seen.current.add(s);
      fn();
    }
  };
  useEffect(() => {
    if (h.connectionError)
      record("error-" + thread, () =>
        inspector("error", { error: h.connectionError.name }),
      );
    if (thread === "native-thread" && h.hasOlder && ids === "newest") {
      record("initial", () => {
        inspector("initial", { ids });
        h.loadOlder();
      });
      if (h.loadingOlder) record("loading", () => inspector("loading"));
      if (h.olderError)
        record("retry", () => {
          inspector("retry", {
            error: h.olderError.name,
            message: h.olderError.message,
          });
          h.loadOlder();
        });
    }
    if (
      thread === "native-thread" &&
      h.negotiated &&
      !h.hasOlder &&
      ids === "earlier,newest"
    )
      record("page", () => inspector("page", { ids }));
    if (thread === "native-thread" && ids === "earlier,newest,live")
      record("live", () => {
        inspector("live", { ids });
        setTimeout(change, 900);
      });
    if (thread === "native-next" && ids === "legacy")
      record("legacy", () => {
        setSuccess(!h.negotiated && !h.hasOlder);
        inspector("legacy", {
          ids,
          negotiated: h.negotiated,
          hasOlder: h.hasOlder,
        });
      });
  }, [h, ids, thread]);
  return (
    <View
      style={{
        flex: 1,
        paddingHorizontal: 24,
        paddingTop: 78,
        backgroundColor: "#f7f6f3",
      }}
    >
      <Text style={{ fontSize: 14, color: "#504477", marginBottom: 12 }}>
        CopilotKit · React Native
      </Text>
      <Text style={{ fontSize: 32, fontWeight: "700", marginBottom: 22 }}>
        Saved thread
      </Text>
      {h.hasOlder ? (
        <Pressable accessibilityRole="button" onPress={h.loadOlder}>
          <Text>
            {h.loadingOlder
              ? "Loading earlier messages"
              : h.olderError
                ? "Retry earlier messages"
                : "Load earlier messages"}
          </Text>
        </Pressable>
      ) : null}
      <ScrollView>
        {h.messages.map((m) => (
          <Text key={m.id} style={{ fontSize: 18, paddingVertical: 10 }}>
            {String(m.content)}
          </Text>
        ))}
      </ScrollView>
      <Text style={{ marginBottom: 50, color: "#414849" }}>
        {success
          ? "Earlier page, live update and thread switch verified"
          : h.negotiated
            ? "Paged history"
            : "Full history"}
      </Text>
    </View>
  );
}
function App() {
  const [id, setId] = useState("native-thread");
  return (
    <CopilotKitProvider runtimeUrl={origin}>
      <Saved thread={id} change={() => setId("native-next")} />
    </CopilotKitProvider>
  );
}
registerRootComponent(App);
