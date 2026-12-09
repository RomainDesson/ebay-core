# Splits the errors of `oasdiff breaking --format json --lang en` (an array; level 3 = error)
# for the CI job `contract`. A new error code is a minor change (CHANGELOG.md, version policy),
# but oasdiff reports a value added to the `error/code` enum as an error: those entries are
# ignored, every other error blocks. The property name is only in the English `text`.
def newErrorCode:
  .id == "response-property-enum-value-added"
  and (.text | test("^added the new `[^`]+` enum value to the `error/code` response property for the response status `[^`]+`$"));

map(select(.level == 3))
| { ignored: map(select(newErrorCode)), blocking: map(select(newErrorCode | not)) }
