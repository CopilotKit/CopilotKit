package intelligence

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strings"
)

// ErrThreadHistoryFormat indicates that the platform did not return negotiated AG-UI messages.
var ErrThreadHistoryFormat = errors.New("platform did not return negotiated AG-UI history")

// GetThreadRunHistory reads the full AG-UI model history authorized for this thread and app user.
// The platform builds this transcript before applying page limits. Decode one message at a
// time so a large history needs only one request and no second copy of the whole JSON body.
func (c *Client) GetThreadRunHistory(ctx context.Context, threadID, userID string) ([]any, error) {
	if strings.TrimSpace(threadID) == "" || strings.TrimSpace(userID) == "" {
		return nil, &Error{Status: 400}
	}
	path := "/api/threads/" + url.PathEscape(threadID) + "/messages?userId=" + url.QueryEscape(userID) + "&format=agui"
	var messages []any
	err := c.readResponse(ctx, "GET", path, nil, nil, func(reader io.Reader, _ []byte) error {
		result, err := decodeRunHistory(json.NewDecoder(reader))
		if err != nil {
			return &Error{Status: 502, cause: err}
		}
		messages = result
		return nil
	})
	return messages, err
}

func decodeRunHistory(dec *json.Decoder) ([]any, error) {
	if err := readDelimiter(dec, '{'); err != nil {
		return nil, err
	}
	var messages []any
	agui := false
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return nil, err
		}
		switch key {
		case "format":
			format, err := dec.Token()
			if err != nil {
				return nil, err
			}
			if format != "agui" {
				return nil, ErrThreadHistoryFormat
			}
			agui = true
		case "messages":
			if err := readDelimiter(dec, '['); err != nil {
				return nil, err
			}
			messages = []any{}
			for dec.More() {
				var message map[string]any
				if err := dec.Decode(&message); err != nil {
					return nil, err
				}
				if message == nil {
					return nil, ErrThreadHistoryFormat
				}
				messages = append(messages, message)
			}
			if err := readDelimiter(dec, ']'); err != nil {
				return nil, err
			}
		default:
			if err := skipHistoryField(dec); err != nil {
				return nil, err
			}
		}
	}
	if err := readDelimiter(dec, '}'); err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		if err != nil {
			return nil, err
		}
		return nil, ErrThreadHistoryFormat
	}
	if !agui || messages == nil {
		return nil, ErrThreadHistoryFormat
	}
	return messages, nil
}

// readDelimiter verifies the envelope shape without buffering an array or object.
func readDelimiter(dec *json.Decoder, want json.Delim) error {
	token, err := dec.Token()
	if err != nil {
		return err
	}
	if token != want {
		return ErrThreadHistoryFormat
	}
	return nil
}

// skipHistoryField consumes optional response metadata without retaining its contents.
func skipHistoryField(dec *json.Decoder) error {
	depth := 0
	for {
		token, err := dec.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('{'), json.Delim('['):
			depth++
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
		if depth == 0 {
			return nil
		}
	}
}
