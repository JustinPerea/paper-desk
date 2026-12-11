# harness/data

## en_US.txt

The English word list that `hyphenation.py` uses to decide whether a line-end hyphen splits one word ("con-" +
"stitutes") or belongs to a compound ("multi-" + "hop").

- Source: SCOWL (Spell Checker Oriented Word Lists) by Kevin Atkinson, https://wordlist.aspell.net. The release is
  2026.02.25, the plain word list behind its Hunspell `en_US` dictionary.
- Download: `wordlist-en_US-2026.02.25.zip` from https://sourceforge.net/projects/wordlist/files/speller/2026.02.25/
  (SHA-256 `caeb6ee8a38e98ccbd6e5c717889a1bab68073dcba8a9c0ca6570641926913e9`).
- Size and variant: SCOWL size 60, American spelling (`en_US`), one spelling variant per word, which are the options
  of the default dictionary. Its README says the default dictionaries correspond to size 60. The large dictionaries
  (size 70) are not used.
- `en_US.txt` is the file from the zip, unchanged: 109,902 lines, CRLF line ends, 1,143,387 bytes, SHA-256
  `fe44d9ed8804beb4dfb78c10e1625e9a1f670f0b3074094c92e70bde6e6b0ac9`. `.gitattributes` marks it `-text`, so git
  keeps those bytes.
- `README_en_US.txt` is also the file from the zip, unchanged (SHA-256
  `d63c711523fc9504fb71e1278489c6d7bb8cafcba75158c107cd17844955470f`). Its "COPYRIGHT, SOURCES, and CREDITS" section
  holds the copyright notice and permission the list is distributed under, which must travel with it.

`hyphenation.lexicon()` reads the list, skips the entries with an apostrophe (possessives and contractions), and
folds case. The words the list gives in lower case only (not names) are the ones that count as words in their own
right.

To check the file against the release:

```sh
curl -fsSLO https://downloads.sourceforge.net/project/wordlist/speller/2026.02.25/wordlist-en_US-2026.02.25.zip
shasum -a 256 wordlist-en_US-2026.02.25.zip
unzip -p wordlist-en_US-2026.02.25.zip en_US.txt | shasum -a 256
```
