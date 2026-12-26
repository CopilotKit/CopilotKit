package com.copilotkit.showcase.springai;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class DocumentStreamTest {

    @Test
    void cutOffBackslashIsNotPublished() {
        assertThat(DocumentStream.partialContent("{\"content\":\"Hi\\")).isEqualTo("Hi");
        assertThat(DocumentStream.partialContent("{\"content\":\"Hi\\n\"}")).isEqualTo("Hi\n");
        assertThat(DocumentStream.partialContent("{\"content\":\"hello \\")).isEqualTo("hello ");
        assertThat(DocumentStream.partialContent("{\"content\":\"hello \\\"\"}")).isEqualTo("hello \"");
    }

    @Test
    void cutOffUnicodeEscapeIsNotPublishedAndCompleteOneIsDecoded() {
        assertThat(DocumentStream.partialContent("{\"content\":\"caf\\u00")).isEqualTo("caf");
        assertThat(DocumentStream.partialContent("{\"content\":\"caf\\u00e9\"}")).isEqualTo("café");
        // First half of a surrogate pair only: wait for the second half.
        assertThat(DocumentStream.partialContent("{\"content\":\"x\\ud83d")).isEqualTo("x");
        assertThat(DocumentStream.partialContent("{\"content\":\"x\\ud83d\\ude00\"}")).isEqualTo("x😀");
    }

    @Test
    void equalLengthCompleteValueReplacesPreview() {
        DocumentStream stream = new DocumentStream();
        String prefix = "a".repeat(DocumentStream.MIN_PREVIEW_STEP);
        // The partial parser would have shown "hello \" for this cut-off text;
        // the preview now stops before the backslash.
        assertThat(stream.onPartial("c1", "{\"content\":\"" + prefix + "hello \\"))
                .isEqualTo(prefix + "hello ");
        stream.onComplete("{\"content\":\"" + prefix + "hello \\\"\"}");
        assertThat(stream.finalDocument()).isEqualTo(prefix + "hello \"");
    }

    @Test
    void shorterCompleteValueReplacesPreview() {
        DocumentStream stream = new DocumentStream();
        String longDraft = "b".repeat(DocumentStream.MIN_PREVIEW_STEP * 2);
        assertThat(stream.onPartial("c1", "{\"content\":\"" + longDraft)).isEqualTo(longDraft);
        stream.onComplete("{\"content\":\"short\"}");
        assertThat(stream.finalDocument()).isEqualTo("short");
    }

    @Test
    void previewsArePublishedOnlyAfterEnoughGrowth() {
        DocumentStream stream = new DocumentStream();
        assertThat(stream.onPartial("c1", "{\"content\":\"")).isNull();
        assertThat(stream.onPartial("c1", "a".repeat(DocumentStream.MIN_PREVIEW_STEP - 1))).isNull();
        assertThat(stream.previewPublished()).isFalse();
        assertThat(stream.onPartial("c1", "a")).hasSize(DocumentStream.MIN_PREVIEW_STEP);
        assertThat(stream.onPartial("c1", "bbb")).isNull();
        assertThat(stream.previewPublished()).isTrue();
        // A draft is never promoted: without a merged call there is no final document.
        assertThat(stream.finalDocument()).isNull();
    }

    @Test
    void invalidCompleteArgumentsGiveNoFinalDocument() {
        DocumentStream stream = new DocumentStream();
        stream.onPartial("c1", "{\"content\":\"" + "c".repeat(DocumentStream.MIN_PREVIEW_STEP));
        stream.onComplete("{\"content\":\"" + "c".repeat(DocumentStream.MIN_PREVIEW_STEP)); // cut off
        assertThat(stream.finalDocument()).isNull();
        stream.onComplete("{\"content\":42}");
        assertThat(stream.finalDocument()).isNull();
    }

    @Test
    void whitespaceOnlyCompleteValueIsAFinalDocument() {
        DocumentStream stream = new DocumentStream();
        stream.onComplete("{\"content\":\"\\n\\n\"}");
        assertThat(stream.finalDocument()).isEqualTo("\n\n");
    }

    @Test
    void completeArgumentsWithTrailingTokensAreRejected() {
        assertThat(DocumentStream.completeContent("{\"content\":\"\"} garbage")).isNull();
        assertThat(DocumentStream.completeContent("{\"content\":\"\"}")).isEmpty();
    }

    @Test
    void closeStopsPreviewsAndReportsWhetherOneWasSent() {
        DocumentStream stream = new DocumentStream();
        java.util.List<String> sent = new java.util.ArrayList<>();
        stream.publishPartial("c1", "{\"content\":\"" + "d".repeat(DocumentStream.MIN_PREVIEW_STEP), sent::add);
        assertThat(sent).hasSize(1);
        assertThat(stream.close()).isTrue();
        stream.publishPartial("c1", "e".repeat(DocumentStream.MIN_PREVIEW_STEP * 2), sent::add);
        assertThat(sent).hasSize(1);
        assertThat(new DocumentStream().close()).isFalse();
    }
}
