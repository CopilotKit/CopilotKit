package com.copilotkit.showcase.springai;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.util.HashMap;
import java.util.Map;

/**
 * Builds the {@code write_document} document for the shared-state streaming
 * demo from streamed tool-call argument deltas.
 *
 * <ul>
 *   <li>Previews come from the partial argument JSON. An escape sequence that
 *       is cut off at the end of the received text (a lone backslash, or a
 *       {@code \\u} with fewer than four hex digits) is not published, so a
 *       preview never shows a raw backslash that the next delta would correct.</li>
 *   <li>A preview is published only after it has grown by at least
 *       {@link #MIN_PREVIEW_STEP} characters (or no longer extends the last
 *       preview), to limit how many state events one document causes.</li>
 *   <li>The final document comes only from the complete arguments of the
 *       merged tool call, parsed as JSON. It replaces any preview, even when
 *       it is equal in length, shorter, or blank. Without valid complete
 *       arguments there is no final document, and previews are discarded.</li>
 * </ul>
 *
 * <p>Thread-safe: the reactive stream may deliver chunks on different threads.
 */
final class DocumentStream {

    /** Minimum growth, in characters, between two published previews. */
    static final int MIN_PREVIEW_STEP = 32;

    private static final ObjectMapper JSON = new ObjectMapper();

    private final Map<String, StringBuilder> partialArgs = new HashMap<>();
    private String lastPreview;
    private String finalDocument;

    /**
     * Adds one argument delta for the tool call {@code key}.
     *
     * @return the preview to publish now, or {@code null} to publish nothing
     */
    synchronized String onPartial(String key, String delta) {
        StringBuilder args = partialArgs.computeIfAbsent(key, k -> new StringBuilder());
        args.append(delta);
        String value = partialContent(args.toString());
        if (value == null || value.equals(lastPreview)) {
            return null;
        }
        int publishedLength = lastPreview == null ? 0 : lastPreview.length();
        boolean extendsLast = lastPreview == null || value.startsWith(lastPreview);
        if (extendsLast && value.length() - publishedLength < MIN_PREVIEW_STEP) {
            return null;
        }
        lastPreview = value;
        return value;
    }

    /** Records the complete arguments of the merged {@code write_document} call. */
    synchronized void onComplete(String completeArgs) {
        String value = completeContent(completeArgs);
        if (value != null) {
            finalDocument = value;
        }
    }

    /** True when at least one preview was published. */
    synchronized boolean previewPublished() {
        return lastPreview != null;
    }

    /**
     * The document to store at the end of the run: the {@code content} of the
     * complete {@code write_document} arguments, or {@code null} when no
     * valid complete call arrived. Drafts are never promoted to the final
     * document.
     */
    synchronized String finalDocument() {
        return finalDocument;
    }

    /**
     * Parses {@code content} from complete arguments JSON.
     *
     * @return the text value, or {@code null} when the arguments are not valid
     *         JSON or {@code content} is not a top-level string
     */
    static String completeContent(String argsJson) {
        if (argsJson == null) {
            return null;
        }
        try {
            JsonNode content = JSON.readTree(argsJson).get("content");
            return content != null && content.isTextual() ? content.asText() : null;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Extracts the decoded value of the {@code "content"} key from a possibly
     * incomplete arguments JSON string, stopping before an escape sequence
     * that is not complete yet.
     *
     * @return the partial content, or {@code null} if the value has not started
     */
    static String partialContent(String argsJson) {
        if (argsJson == null) {
            return null;
        }
        int keyIdx = argsJson.indexOf("\"content\"");
        if (keyIdx < 0) {
            return null;
        }
        int colonIdx = argsJson.indexOf(':', keyIdx + "\"content\"".length());
        if (colonIdx < 0) {
            return null;
        }
        int i = colonIdx + 1;
        while (i < argsJson.length() && Character.isWhitespace(argsJson.charAt(i))) {
            i++;
        }
        if (i >= argsJson.length() || argsJson.charAt(i) != '"') {
            return null;
        }
        i++;
        StringBuilder value = new StringBuilder();
        while (i < argsJson.length()) {
            char c = argsJson.charAt(i);
            if (c == '"') {
                break;
            }
            if (c != '\\') {
                value.append(c);
                i++;
                continue;
            }
            if (i + 1 >= argsJson.length()) {
                break; // escape cut off after the backslash
            }
            char next = argsJson.charAt(i + 1);
            switch (next) {
                case '"' -> value.append('"');
                case '\\' -> value.append('\\');
                case '/' -> value.append('/');
                case 'n' -> value.append('\n');
                case 't' -> value.append('\t');
                case 'r' -> value.append('\r');
                case 'b' -> value.append('\b');
                case 'f' -> value.append('\f');
                case 'u' -> {
                    if (i + 6 > argsJson.length()) {
                        i = argsJson.length(); // \\u escape cut off: stop here
                        continue;
                    }
                    String hex = argsJson.substring(i + 2, i + 6);
                    try {
                        value.append((char) Integer.parseInt(hex, 16));
                    } catch (NumberFormatException e) {
                        value.append(next);
                    }
                    i += 6;
                    continue;
                }
                default -> value.append(next);
            }
            i += 2;
        }
        // Do not end on the first half of a surrogate pair whose second half
        // has not arrived yet.
        int last = value.length() - 1;
        if (last >= 0 && Character.isHighSurrogate(value.charAt(last))) {
            value.setLength(last);
        }
        return value.toString();
    }
}
