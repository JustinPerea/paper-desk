/**
 * The declared blocks the agent writes into the bundle, as harness/blocks.json defines them (a test holds the two
 * equal; agent code can't read workspace files). A block's open and close strings each hold a character outside the
 * model's alphabet (figure-output.ts MODEL_ALPHABET), so text a model wrote can't open or close one.
 *
 * No Node built-ins.
 */
export const BLOCKS = {
  model_text: {
    open: "<!-- model text -->",
    close: "<!-- end model text -->",
    /** The line starts the figure step writes model text after: type, each image_text entry, reading, in that order. */
    prefixes: ["Type: ", "- Read: ", "**Reading.** "],
  },
} as const;
