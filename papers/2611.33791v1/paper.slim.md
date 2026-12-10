# ExtractBench Pro: The Long Tail of Document Extraction

> **Extraction note:** Sections labelled "(written during extraction, not paper text)", "*Explanation added during extraction*", figure transcriptions, and `> **Extraction note:**` callouts are extractor-generated aids or measurements, not statements by the paper's authors. Do not cite extractor-computed values as results reported by the paper.

**Authors:** Boyang Zhang, Justin Xu, Adrian Lyjak, Eli Stewart, Simon Suo
**Source:** `2611.33791v1.pdf` · 33 PDF pages

**Author block as printed (from page 1 of the PDF):**

> Boyang Zhang^∗ Justin Xu^∗ Adrian Lyjak Eli Stewart Simon Suo  
> {boyang, justin, adrian, eli, simon}@runllama.ai

*Extracted by the PDF route: arXiv has no TeX source for this paper, so every word below comes from the PDF text layer as printed. Equations: no LaTeX engine (not installed (put the docling executable on PATH to enable)); 1 display is printed from where the PDF draws its glyphs (structure inferred from positions).*

## Abstract

We present ExtractBench Pro, a schema-guided document extraction benchmark that tests six challenging modes of extraction underrepresented in existing datasets. It is created following a framework for synthetic document generation, in which deterministic document generators assemble challenging components into documents that are designed to be difficult at a level calibrated for frontier systems. We synthesize 100 realistic documents spanning a diverse range of styles. On this data, we evaluate ten coding agents and eight extraction API configurations for accuracy, grounding, and their ability to perfectly extract documents. No extraction system extracts more than 61% of documents error-free. The strongest general-purpose coding agents, Claude Code Opus 5.5 and Codex GPT-6 Astra, outperform specialized extraction APIs on both perfect-document rate and Value F1, but at a higher cost per page. Among specialized extraction APIs, LlamaExtract spans the lower-cost frontier, with Agentic Plus Max Effort approaching the strongest coding agent on both perfect-document rate and Value F1 at lower cost per page. Our analysis of coding agent traces identifies intelligent image processing and programmatic reasoning, but also failures in applying document-specific definitions and recovering relationships from diagrams. We release ExtractBench Pro and these evaluation results as resources for the future development of improved frontier extraction systems.

Technical report · November 2026 Dataset Evaluation code Website

**Figure (unnumbered).**

*Image: `figures/unnumbered1.png` (page 1 of the PDF, cropped; no caption found).*

## 1 Introduction

An initial task in many automated document processing workflows is to convert an unstructured PDF document into a structured JSON object, while following a schema. It enables valuable automation in domains such as finance, legal, and manufacturing, on documents such as tax forms, case filings, and spec sheets. However, the standard of quality needed for many of these applications is perfection. Mistakes incur costly additional human review and correction, especially if they are not caught until later in a workflow. Therefore, accuracy and price, in that order, tend to be the most important metrics to measure in the task of schema-guided document extraction.

Accuracy is measured, sometimes alongside cost, on benchmarks such as ExtractBench [25], LongArray-Extract [6], and VAREX [2]. Each benchmark typically targets a set of challenges representative of a specific set of real-world extraction workloads. However, many extractors now rank above 95% on the headline metrics of most existing benchmarks [7, 15], driven by advances in vision language models (VLMs) and their harnesses. Despite this, many real-world documents still suffer poor extraction performance, even with the most powerful models. Domains such as engineering and planning feature documents containing non-textual elements like relational

*Equal contribution.

diagrams, charts, and maps. Private documents also tend to have custom terminology and interpretation rules that change the meaning of even textual elements. This con-stitutes a long tail of document extraction, and a gap in existing benchmarks that makes it difficult for practition-ers to assess which extractor is best suited to real-world applications. A benchmark is needed that can controllably target challenges in the long-tail gap, at a difficulty level appropriate for evaluating frontier systems.

In this work, we present ExtractBench Pro, a benchmark for the long tail of document extraction. To meet frontier benchmarking needs, it is constructed following a framework for synthetic document generation, using coding agents to write deterministic generators that produce documents, schemas, and ground truth extractions from simple inputs. We refer to real-world long-tail documents to design a set of reusable components that can be instantiated into elements which are challenging to extract. These elements are composed to form documents, with precise control over style and difficulty. The resulting dataset con-sists of 100 documents split into six challenge groups: interpretation rules, custom terminology, conditional aggregation, relational diagrams, charts and maps, and long single pages.

We evaluate specialized extraction APIs and coding agents on ExtractBench Pro. Extraction APIs tend to have lower, usually fixed, costs per page compared to

**Figure 1.** Selected page regions from ten generated ExtractBench Pro documents spanning all six challenge groups, illustrating their visual diversity and complexity.

*Printed label: "Figure 1". Image: `figures/fig1.png` (page 2 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (154 tokens) → `parts/fig1.md`

coding agents which achieve generally higher accuracy through iterative reasoning and code execution. Nev-ertheless, the benchmark is difficult for all extractors. The highest-performing system by perfect-document rate, Claude Code Opus 5.5, extracts just 61% of documents perfectly, at a cost of 41.2 ¢/page. Among specialized APIs, LlamaExtract’s tiers trace the lower end of the cost-quality frontier. LlamaExtract’s highest-accuracy offer-ing, Agentic Plus Max Effort, extracts 56 documents perfectly at 36.6¢ per page, compared with 59 perfect documents by Codex GPT-6 Astra at more than 2.5 times the cost per page. We analyze the traces of coding agents and discover impressive instances of image processing and programmatic reasoning in the most successful extractors, providing intuitions for how frontier systems may further advance performance on ExtractBench Pro.

Our contributions are:

- A configurable framework for generating documents and ground truth together. Generators deterministically assemble high-fidelity documents mod-elled after real-life examples. They can be calibrated to challenge frontier extraction systems.

- A challenging benchmark for schema-guided document extraction. ExtractBench Pro covers seven business domains and six challenge groups requiring document rules, calculations, and visual interpretation of non-textual elements.

- A systematic evaluation of frontier extraction systems. We compare ten coding agents and eight extraction API configurations on Value F1, perfect extraction rate, Grounding F1, cost, and completion time. We ex-amine their traces and mistakes and develop intuitions

for how future extraction systems may improve.

## 2 Related Work

Methods for Document Extraction. Single-pass extraction involves a general-purpose or specialized VLM reading the document and generating its output without iterative inspection. Context and output limits are challenges for long tasks [8, 17] such as those found in this work, excluding these approaches from our evaluation.

Coding agents combine a VLM with a general-purpose harness and tools. Applying those tools toward document extraction, an agent can inspect documents repeatedly, compute intermediate results, access files, and revise its outputs. Codex and Claude Code accept the document and schema as files and can use code to navigate pages, process records, and check a candidate answer [1, 18]. These operations are relevant when evidence is distributed, or requested values require calculations. However, repeated inspection and computation increase cost and may delay completion.

Meanwhile, specialized extractors provide managed workflows for document processing and structured output. Services such as Datalab, Extend, LlamaExtract, and Reducto handle document ingestion and schema-guided extraction through an API; some also return source locations [3, 5, 16, 20]. We evaluate these services alongside coding agents to measure how their different approaches handle the same combinations of reasoning, visual interpretation, and long-document navigation.

**Table 1.** Coverage of extraction challenges and evaluation measures. Checkmarks indicate reported coverage; blank cells indicate no reported coverage. Grounding scores source locations, and cost measures extraction spending. Pro combines these measures with tasks requiring computed values and chart evidence, including printed chart content.

*Printed label: "Table 1".*

> **Slim view:** table (9 rows) omitted (241 tokens) → `parts/table01.md` · CSV: `tables/table01.csv`

*Data: `tables/table01.csv`*

Benchmarks for Document Extraction. Early document-extraction benchmarks evaluate a single pre-defined set of fields. FUNSD and SROIE study forms and receipts [10, 11]; Kleister extends extraction to long documents [23], while DocILE and RealKIE add business layouts, line items, and enterprise domains [22, 24].

Schema-guided benchmarks test whether systems can adapt to a set of fields provided at extraction time. Contex-tual AI’s ExtractBench emphasizes schema breadth and nested outputs [8], ExStrucTiny examines reformulated requests and answer localization [21], and VAREX and UniKIE-Bench vary schemas, layouts, and document conditions [2, 12]. LongArray-Extract tests recovery of complete record arrays as their length, formatting, and page organization vary [6]. LongExtractionBench evaluates completeness and execution failures on long reports and filings with large, repeated tables [17].

The main basis of this work, ExtractBench, extends schema-guided evaluation across varied extraction tasks and document conditions [25]. It introduces the simulta-neous evaluation of systems along value accuracy, source grounding, and cost. Table 1 compares their challenge coverage and evaluation measures. ExtractBench Pro builds on these evaluation axes to target the long tail of extraction tasks that remain difficult for frontier systems. We use controlled synthesis to calibrate task difficulty while preserving realism and diversity.

Synthetic Document Generation. Synthetic documents support evaluation by pairing known ground truth with controllable content and presentation. They let one construct rare or difficult cases that are hard to collect, and vary selected properties while holding others fixed to isolate failure causes, as VAREX does with document representations [2]. The challenge is to achieve this control while capturing the diversity and fidelity of real-world documents.

real documents to configurable components and schemas, as in DocCreator and FlexDoc [4, 13, 19]. Achieving realism through these approaches depends on increasingly sophisticated construction rules. DocGenie and DocDjinn use reference images to guide VLM-generated content and layout, with DocDjinn also producing task annotations [9, 14]. This offers flexibility, but generative models within document generation can introduce hallu-cinations and reduce reproducibility [9]. Our approach uses coding agents to make sophisticated generation programs practical to implement and refine, grounded in real documents. The resulting programs jointly produce documents, schemas, and annotations through deterministic execution, with configurable content and presentation that let us compose difficult tasks for frontier extraction systems.

## 3 Controllable Synthesis of Extraction Tasks

To evaluate targeted extraction challenges, we need tasks that reflect real documents and whose content and presentation can be varied to control difficulty. We introduce a synthesis framework that turns structures and conventions from real documents into configurable generation programs (Figure 2). We first formalize the extraction task (Section 3.1). The framework uses a hierarchy of reusable elements, pages, and documents to control content and presentation, while jointly generating documents, extraction schemas, and annotations from shared data (Section 3.2). Coding agents implement and refine these programs using real references and validation feedback (Section 3.3).

Prior work has progressed from layouts mined from

**Figure 2.** Coding agents build configurable generators from real references and revise them using verifier feedback. Each generator produces a document, extraction schema, and ground truth from shared data, with controls over content and presentation. In the highlighted example, the generator draws 11 beats on an ECG strip and computes the expected rate band using the counting rule printed in the document.

*Printed label: "Figure 2". Image: `figures/fig2.png` (page 4 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (328 tokens) → `parts/fig2.md`

### 3.1 Task Definition

Given a PDF document and a user-supplied JSON schema, an extractor system must return all requested values and records that are evident from the document, in the form of a JSON object. The schema specifies the fields, types, and descriptions; the document supplies the evidence needed to determine their values. Descriptions may include clarifying information such as instructions for formatting, when to extract null, or even restrictions on what counts as evidence. Each scalar value (null, text, number, boolean) in the extracted object may also be annotated with one or more page indices or bounding boxes indicating where the evidence for that field is located in the document.

### 3.2 From Real Documents to Synthetic Tasks

Grounding in real documents. Real reference documents guide both the structures we reproduce and the information we ask an extractor to recover. We encode their layouts and interpretation conventions in reusable, deterministic programs called generators. Each generator produces a family of tasks with related schemas.

When executed, a generator begins by filling a fictional underlying data model according to a generator-specific schema. This data model supplies both the values presented in the document and the ground-truth extractions.

- Hierarchical composition and control. The document is populated from the data model and assembled following a multi-level hierarchy. This separation allows content, visual style, and evidence placement to vary within reusable structures: • Elements. Reusable document components such as tables, charts, diagrams, and prose are instantiated with data from the data model and styling from the configuration. We render components using SVG and HTML/CSS. These components are shared across multiple generators.

- Pages and sections. Layouts arrange elements into pages and sections, controlling where related evidence appears. Additional flavour text and brand-identifiable elements inspired by reference documents are fiction-alized and regenerated by the generator to protect the anonymity of the original source. Pagination can cause tables and prose to be broken across pages, which can add extraction difficulty.

- Document. At the top level, the pages are assembled, potentially with perception-related transformations, and rendered as PDFs.

Joint generation from shared data. Using seeded ran-domness, the generator selects names and categories from predetermined fixed pools, and samples dates and numeric values within configured ranges and domain constraints. The document, extraction schema, and annotations are generated jointly from this data model. Derived values are traced in deterministic code, making their derivation reproducible even when extraction requires multiple reasoning steps. Different seeds and configurations produce instances with varied records and presentation.

## ExtractBench Pro

### 3.3 Generator Development with Coding Agents

**Figure 3.** The construction process for the ExtractBench Pro benchmark, starting with challenge mining followed by a feedback cycle to construct appropriately-difficult extraction tasks.

*Printed label: "Figure 3". Image: `figures/fig3.png` (page 5 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (114 tokens) → `parts/fig3.md`

Constructing a generator requires encoding a document’s layout, content, and interpretation rules in reusable code. Coding agents make this practical across diverse document families by adapting the generation program to the details of each reference. They inspect real documents, implement reusable components and layouts, execute the generator, and refine its code by comparing rendered outputs with the references. This process combines atten-tion to document-specific detail with explicit controls over content and presentation.

pages and 144,141 expected scalar values.

### 4.1 Benchmark Construction

Design goals. We construct ExtractBench Pro around three goals: realism, diversity, and difficulty. Documents should reflect real extraction use cases, and schemas should express realistic information needs. Tasks should vary across domains, layouts, and reasoning requirements, while remaining difficult for frontier systems and answerable from the document and schema. Suitable difficult documents are scarce, access can be restricted by privacy and intellectual-property constraints, and manual annotation can introduce errors. Synthesis allows us to control task difficulty and generate annotations from the underlying data.

We explicitly supervise generator development through task requirements and validation feedback. Coding agents depend on these external signals to determine what to reproduce and which outputs are acceptable. First, we provide the agent with reference documents and a description of the intended document, extraction schema, or reasoning required for extraction. Within the joint-generation structure and hierarchy described in Section 3.2, the agent develops the data model, rendering components, and answer logic needed for that document family.

Second, we specify validation criteria for the intended use case and use an ensemble of verifiers to assess generated outputs. We combine programmatic checks with agent and human review to assess visual fidelity, schema validity, and whether the rendered document supports the ground-truth extractions and evidence annotations. We return verification failures as feedback, which the agent uses to refine the generator’s visual fidelity and task be-havior. The resulting program encodes the rendering and answer-computation logic explicitly. We then execute it to generate further instances deterministically while vary-ing their records and presentation. Section 4 describes the requirements and selection criteria used to construct ExtractBench Pro.

Challenge mining. We direct coding agents to conduct an automated search through real documents, published definitions, and schemas for structures and interpretation conventions that pose extraction challenges. These include document-specific rules, dependencies across sections, and visual structures that require precise reading. For terminology tasks, we also probe frontier models on candidate rule sets and retain the sets that produce the most errors. We adapt the selected rules for aggregation tasks.

Task construction. Using the framework in Section 3, we prompt coding agents in parallel to implement generators across domains and document types. The generators share a bank of configurable components derived from the mined references and jointly produce documents, schemas, and annotations. We compose challenges so that

## 4 ExtractBench Pro

ExtractBench Pro contains 100 documents spanning seven domains and six challenge groups, with a total of 2,622

**Table 2.** Dataset composition across challenge groups. Values are scalar fields in the expected output, including nulls.

*Printed label: "Table 2".*

> **Slim view:** table (7 rows) omitted (195 tokens) → `parts/table02.md` · CSV: `tables/table02.csv`

*Data: `tables/table02.csv`*

extracting a value can require several reasoning or per-ceptual steps. For example, computing a total can require tracing relationships in a diagram and applying their al-location percentages to amounts in a distant table. We vary challenge density and placement, including concen-trations beyond those in typical documents. To maintain diversity, we vary layouts and capture conditions and re-ject documents that are too similar to others.

Challenge calibration. We run an ensemble of pilot extractors, including coding agents and specialized APIs, on each generated document and schema, and score their outputs using the metrics in Section 4.2. We target tasks that few or none of these systems extract perfectly and on which most systems fail to resolve the intended challenge. When tasks are too easy, we increase challenge density and repeat the evaluation. We also inspect field-level errors shared by many systems, since these can indicate ambiguous instructions, incorrect annotations, or rendering failures. These findings guide revisions to the generators and tasks.

Dataset composition. The resulting benchmark contains 100 PDF documents produced by 90 generators, with 2,622 pages and 144,141 expected scalar values. It spans 7 domains: finance, energy, government, supply chain, healthcare, law, and real estate. Each document is paired with a JSON extraction schema and ground-truth output. Table 2 summarizes the six challenge groups and their document, page, and field counts. Grounding annotations are available for 81 documents, with bounding boxes covering 78% of expected values across the benchmark.

the number of correct scalars, Md the number of predicted scalar fields, and Gd the number of expected scalar fields in the ground truth. Then Value F1 is

**Eq. (1).**

```text
F_{1,d} = 2C_d/(M_d + G_d). (1)
```

*Automatic rendering: the glyphs the PDF prints, placed by where it draws them: scripts (_ ^), limits, fractions ((a)/(b)), radicals (√) and stacked cases ({ row ; row }) are inferred from glyph positions and sizes, not read from a source; its letters, digits and operators match the printed glyphs (check the structure against the crop). Not engine LaTeX: there is no LaTeX proposal for this display. Crop: `equations/eq1.png`.*

We report the mean across documents. Failed or empty runs score zero, as do late runs under the main scoring cutoff (Section 5.1).

Perfect Value F1. Perfect Value F1 reports the proportion of 100 ExtractBench Pro documents with no scored value errors (that is, F1,d = 1). Intuitively, it represents the proportion of documents that the user of an extractor system may expect to need no corrections. An error in any part of a document prevents a perfect score, even when many other fields are correct.

Grounding F1. Grounding F1 is computed similarly to Value F1, but a scalar counts as correct only if it satisfies the Value F1 rules and is correctly grounded according to the ExtractBench scorer [25].

Cost per page. Cost per page is measured using a document’s recorded total cost in USD (including spending on failed and late runs), divided by its page count. Across the entire dataset, we follow ExtractBench conventions and macro-average this across all documents with equal weighting per document.

## 5 Experiments

### 5.1 Setup

### 4.2 Evaluation Metrics

Value F1. We reuse the ExtractBench scorer [25], which aligns repeated records, normalizes values, and compares scalar fields with the expected output. A value is correct if it matches the expected value or an accepted alternate after normalization. For a document d, let Cd be

We evaluate ten coding-agent configurations from OpenAI, Anthropic, Google, and Meta, alongside eight extraction API configurations across five commercial providers: four tiers of LlamaExtract (Cost Effective, Agentic, Agentic Plus, and Agentic Plus Max Effort) and the flagship extraction tier from each of Datalab, Extend, Pulse, and Reducto (Table 3). Coding agents receive the

**Figure 4.** Perfect Value F1 and mean document-level cost per page. The dashed line joins the observed cost-quality frontier.

*Printed label: "Figure 4". Image: `figures/fig4.png` (page 7 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (244 tokens) → `parts/fig4.md`

PDF and schema as files and are asked to return evidence. Each agent runs in an isolated environment, and every step is recorded for later analysis. Meanwhile, APIs receive the same inputs through their extraction interfaces. All systems are evaluated with a three-hour limit per document, including retries. Failed runs, empty outputs, and runs exceeding this limit remain in the accuracy denomi-nator and score zero.

### 5.2 Overall Results

Overall, the top extraction systems on ExtractBench Pro extract at most 61% of documents perfectly: 61 by Claude Opus 5.5, 59 by Codex GPT-6 Astra, and 56 by LlamaExtract Agentic Plus Max. Interestingly, it is not the same documents which are extracted perfectly by all systems, demonstrating clear advantages and tradeoffs between systems; combined, 84 documents are extracted perfectly by at least one of the 3 aforementioned systems, and 91 by at least one of the 18 systems evaluated in this paper. Therefore, there is room for future advancements combining those strengths to surpass the 61% frontier.

For comparison, applying ExtractBench’s 30-minute scoring cutoff to the same saved outputs reduces Opus’s Perfect Value F1 from 61% to 51%, and Value F1 from 93.1% to 75.4% (Table 7). All extraction APIs except Datalab retain their scores under this cutoff, consistent with their generally lower latency, while non-Codex coding agents incur the largest accuracy losses.

High Value F1 can coexist with low Perfect Value F1. On weaker-performing systems, perfect document rate tends to decline faster than average Value F1, demonstrating that it is far more difficult to extract a document perfectly (thereby solving all challenges present in that document) than it is to extract most of the values correctly. For example, although Pulse Effort achieves about 75% of the Value F1 of the leading extractors, it extracts less

**Table 3.** Overall results. Bold and underline mark the highest and second-highest scores in each quality column. LE: LlamaExtract; CC: Claude Code.

*Printed label: "Table 3". Printed across pages 7–8; the header row repeated on later pages is given once.*

> **Slim view:** table (43 rows) omitted (2254 tokens) → `parts/table03.md` · CSV: `tables/table03.csv`

*Data: `tables/table03.csv`*

**Table 4.** Perfect Value F1 / Value F1 by challenge, in percent. Bold and underline mark the highest and second-highest scores in each column. LE: LlamaExtract; CC: Claude Code.

*Printed label: "Table 4".*

> **Slim view:** table text (no cell grid detected) omitted (4 tokens) → `parts/table04.md`

than one-third as many documents perfectly.

Viewing results against cost clarifies the tradeoff between coding agents and extraction APIs (Figure 4). Coding agents reach the highest accuracy by writing custom scripts without a per-page budget, whereas specialized extraction APIs trade some ceiling for lower, pre-dictable per-page pricing. LlamaExtract Cost Effective, LlamaExtract Agentic, Datalab Accurate, LlamaExtract Agentic Plus Max Effort, and Claude Code Opus 5.5 form the observed cost-quality frontier. LlamaExtract Agentic outperforms most competing APIs and mid-tier coding agents, while Agentic Plus Max achieves 56% Perfect Value F1 and 92.7% Value F1 at less than 40% of Astra’s per-page cost.

### 5.3 Results by Challenge

Separating results by challenge group explains why no single system dominates (Table 4). By Perfect Value F1, Claude Opus 5.5 leads relational diagrams and charts and maps, GPT-6 Astra leads long single pages and ties Datalab Accurate on conditional aggregation, and LlamaExtract Agentic Plus Max leads custom terminology. Agentic Plus Max, Claude Opus, and Gemini Hydrogen tie on interpretation rules. Within LlamaExtract, the lower-cost Agentic and Agentic Plus tiers already perform strongly on text- and rule-heavy splits, while Max Effort makes the biggest difference on diagrams, charts, and long sheets. No single system leads every challenge group.

### 5.4 Trace Analysis

We inspected saved tool calls, generated scripts, and intermediate outputs by coding agents. The agents constructed sophisticated task-specific programs that combined extracted observations with document-defined rules. For example, on a fund-structure document, Codex Astra tran-scribed ownership relationships from handwritten diagrams, extracted funding amounts from tables, and prop-agated contributions through the resulting structure using exact-decimal arithmetic.

Visual extraction also involved explicit measurement and image processing. On a scanned time–location chart, Astra corrected image skew, traced activity lines, and mapped their endpoints to the document’s week and dis-tance rulers. It then used geometric intersections to calcu-late progress and crossing counts.

Despite these impressive programs, coding agents are still susceptible to multi-hop reasoning, as a single mistake made at any stage is enough to render the resulting extractions incorrect. A common mistake that triggered this failure was the incorrect interpretation of a rule, such as inclusion in an aggregation condition.

Coding agents also still struggled to provide evidence for derived answers. Systems are biased towards citing labels that appear in literal form in the document, while omitting calculated fields. A correct grounding of those answers would require identifying the many source values and rules used in the calculation.

### 5.5 Realism

Limitations. Pilot performance influenced document selection, and some of those same extractors were then evaluated on the same dataset. Despite being composed of realistic elements, challenge-dense documents do not represent ordinary workloads. Diversity was not measured, nor was human extraction performance studied. We report one result per system and document, so variability was not studied.

To evaluate the realism of the generated documents, a small study was conducted asking six non-expert volun-teers to compare ExtractBench and ExtractBench Pro to real customer-submitted documents sent to a specialized extraction API. The study presented the user with a pair of pages, consisting of one page sampled from real extraction traffic, versus one page sampled from the dataset. Each participant was asked to identify the real page, or ab-stain. Detection rates were 23.8% for ExtractBench and 37.9% for ExtractBench Pro. Therefore, while ExtractBench Pro documents are easier than ExtractBench to dis-criminate from real documents, it is still well below 50% (a random coin toss), demonstrating a reasonable degree of realism.

From qualitative inspection of the pages, the main gaps of fidelity were found to be handwriting and the lack of brand intellectual property such as logos. Synthetic handwriting was easy to distinguish from real handwriting due to the use of fonts. Meanwhile, brand IP is questionable to use in fake documents due to privacy and confidential-ity concerns, and was deliberately avoided in this benchmark.

## 6 Conclusion

We introduce ExtractBench Pro, a benchmark of 100 documents built using configurable, deterministic document generators. This approach lets us compose extraction challenges that remain difficult for frontier systems while generating documents, schemas, and ground truth together. The strongest system extracts only 61% of documents perfectly, while specialized tiers such as LlamaExtract narrow the accuracy gap with general-purpose coding agents at lower per-page cost, and the three leading systems collectively succeed on 84%, suggesting room for improvement by combining their strengths. Our trace analysis shows that coding agents can perform sophisticated visual measurements and computations, yet still fail through incorrect interpretation of document-specific rules. These results motivate extraction systems that can reliably identify and carry those rules through every step of a task, alongside benchmarks that measure complete document extraction rather than average value accuracy alone.

## References

> **Slim view:** reference list (26 entries) omitted (2190 tokens) → `parts/references.md` · data: `references.json`

## A Dataset Details

### A.1 Gallery

The gallery illustrates the range of drawing and chart formats in the generated documents (Figure 5).

**Figure 5.** Pages from twenty documents of ExtractBench Pro, chosen to show the drawn and charted formats.

*Printed label: "Figure 5". Image: `figures/fig5.png` (page 12 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (143 tokens) → `parts/fig5.md`

### A.2 Examples

## holdings[14].value

What is the recorded value of AVELING POWER S A, in the report’s own unit?

**Figure 6.** An example reasoning flow for extracting a value from a document in the Interpretation rules challenge group.

*Printed label: "Figure 6". Image: `figures/fig6.png` (page 13 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (91 tokens) → `parts/fig6.md`

The 13F generator’s data model contains an original holdings report and subsequent filings, each with its own holdings table and amendment type. The generator renders these filings and computes the effective holdings by applying the amendments in order. An extractor must locate AVELING POWER S A, identified by CUSIP WPUI56AD1, which appears in four tables: the original holdings table on page 5, and three amendment tables on pages 14, 23, and 32. To extract the value, the extractor must read Note 2 on page 2, which says that an amendment of type restatement replaces the earlier tables in full. The cover of amendment No. 3 on page 30 has the restatement box checked, so its corresponding table on page 32 takes precedence. Therefore, the extractor should read the value 164,865 from that table.

If the last restatement is ignored and the original table is used, the highlighted value becomes 181,170. The same missed instruction can retain many other superseded holdings and their associated fields from the page 5 table, so this mistake can result in a large number of incorrect extractions: 308 of 3,986 fields, or a penalty of about 7.7 percentage points of lost recall.

#### A.2.2 Custom terminology

## bookings[17].category

Category of Keelson Title & Escrow’s booking.

Page 22

**Figure 7.** An example reasoning flow for extracting a value from a document in the Custom terminology challenge group.

*Printed label: "Figure 7". Image: `figures/fig7.png` (page 15 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (64 tokens) → `parts/fig7.md`

The hotel statement’s data model records each booking’s form, company status, and number of rooms. In this statement, “hosted” has a special meaning supplied by rule C.2 on page 22 (a company booking for 11 or more clients is considered “hosted” no matter what form was used) and by the schema (a “hosted” booking is “business-bought”). Therefore, when the extractor processes booking RB-118 on page 9, where Keelson Title & Escrow has used a Gift form for 30 client reservations, rule C.2 applies and causes those bookings to be reclassified as business-bought.

If Rule C.2 is ignored and the booking form is used to determine the category, RB-118 is incorrectly classified under the “gift” category. The same missed rule can lead to errors on 27 of the 168 expected fields in the document, resulting in a recall loss of about 16.1 percentage points.

#### A.2.3 Conditional aggregation

## weeks[0].other_points

How many other points count in broadcast week BW16?

**Figure 8.** An example reasoning flow for extracting a value from a document in the Conditional aggregation challenge group.

*Printed label: "Figure 8". Image: `figures/fig8.png` (page 16 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (113 tokens) → `parts/fig8.md`

The broadcast report’s data model records weekly audience-rating points, active weeks, commercial avails (advertising slots), and whether sub-channel programs are measured. The generator renders these records in separate tables and computes the expected totals by applying the eligibility rules and caps. To extract “other points” for BW16, an extractor must read the definition on page 2, which states that the other points include both eligible house spots and measured sub-channel points. First, for house spots, the house-spot table on page 7 lists the raw points and active weeks for each program. However, before aggregating them, the extractor must select the rows active in BW16 and apply the caps on page 9. The caps allow two points per commercial avail and twelve points per rotator. For example, FS-02 has 26 raw points and ten avails, so it contributes only 20 points. After applying those caps and filtering to active rows, the extractor obtains a total of 192 house points. Second, the extractor must read the sub-channel table on page 8 and include only measured programs, which contribute 27 and 35 points. The answer is therefore 192 + 27 + 35 = 254 other points.

If the cap is missed for FS-02, its contribution becomes 26 rather than 20 points, making the entire total incorrect. Missing caps for even just that one row would make 21 aggregate fields incorrect out of the document’s 35 expected fields, producing a recall loss of 60 percentage points.

#### A.2.4 Relational diagrams

## dmas[10].customers

How many billing accounts does DMA-383 serve during the audit?

**Figure 9.** An example reasoning flow for extracting a value from a document in the Relational diagrams challenge group.

*Printed label: "Figure 9". Image: `figures/fig9.png` (page 18 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (128 tokens) → `parts/fig9.md`

The water-audit generator’s data model contains a pipe network, valve states, billing zones, account counts, and billed volumes. The generator renders the network as a schematic, prints subsequent valve operations separately, and computes the expected aggregates after applying those operations. An extractor must locate zone Z229, a node on the schematic on page 14, and trace its two connecting lines. One passes through valve BV-8138, drawn open, to DMA-300. The other passes through valve BV-5646, drawn normally closed, to DMA-383. The schematic therefore initially places Z229 in DMA-300. However, the operations record on page 10 says that JOB-6685 opened BV-5646 and closed BV-8138 before the audit period. Applying that change moves Z229 into DMA-383. The extractor must then look up Z229 in the billing table on page 3, which gives 51 accounts. Repeating this for 4 other connected zones, we find that they contribute 56, 152, 208, and 212 additional accounts. Adding Z229 to those 4 zones gives the requested count of 679 accounts for DMA-383.

If the valve operations record is ignored, Z229 remains assigned to DMA-300, and DMA-383 is reported as serving 628 rather than 679 accounts. Missing this operation alone makes ten expected fields incorrect across the two districts. Ignoring the entire valve operations record also misses another zone transfer and a change in the pumping stations supplying the network. Together, these mistakes make 21 of the document’s 129 expected fields incorrect, producing a recall loss of about 16.3 percentage points.

#### A.2.5 Charts and maps

## assemblies.bha_1.vibration_feet

How many feet did BHA 1 drill above its lateral shock limit?

**Figure 10.** An example reasoning flow for extracting a value from a document in the Charts and maps challenge group.

*Printed label: "Figure 10". Image: `figures/fig10.png` (page 20 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (160 tokens) → `parts/fig10.md`

The drilling-report generator constructs depth-indexed mechanics curves and tool runs with class-specific operating limits. It renders the curves on mechanics-log sheets and prints the tool classes and limits elsewhere in the report. To extract this value, an extractor must first visit page 7; a table lookup on that page finds that for BHA 1, the Class A limit is 15 g. On the two illustrated sheets (pages 8 and 9), there are 19 and 16 cells above 15 g, respectively. At 10 feet per cell, those 35 cells give an answer of 350 feet.

The report has a generic 30 g alarm; using that limit instead of the BHA 1 Class A limit results in a count of only 7 cells (4 and 3 cells on pages 8 and 9, respectively), giving 70 feet and undercounting the expected answer by 280 feet.

#### A.2.6 Long single pages

## gr.at_11262_ft

What is the gamma-ray reading at 11,262 ft?

**Figure 11.** An example reasoning flow for extracting a value from a document in the Long single pages challenge group.

*Printed label: "Figure 11". Image: `figures/fig11.png` (page 22 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (86 tokens) → `parts/fig11.md`

The wireline-log generator’s data model contains various curves as a function of depth, and requested depth positions to read values from the curves. As explained at the top of the document, the gamma-ray curve is rendered on a grid with primary (0–150 API) and backup (150–300 API) scales. For example, when the gamma-ray reading goes from 151 to 149, it wraps past the left edge of the grid (exiting the backup scale) and reappears on the right (entering the primary scale). To extract the gamma-ray reading at 11,262 feet, an extractor must first determine which scale applies at that depth. Above 11,262 feet, the trace leaves the right edge of the track and returns from the left, meaning that the 150–300 API backup scale applies. Only then can the position of the trace at 11,262 feet on the depth axis be interpreted. It lies between 60 and 75 API on the primary scale, corresponding to the 210–225 API range on the backup scale.

If the backup-scale instruction is ignored and the printed primary scale is used, the answer becomes 60 to 75 API. Ignoring backup scales in general on this document can produce incorrect intervals and aggregate values for 70 of the 500 requested fields, corresponding to a 14-percentage-point recall loss.

## B Generator Details

### B.1 Sources of the Challenges

With the goal of identifying challenging document elements and patterns, we asked coding agents to inspect real documents, published definitions, and extraction schemas. The agents recorded where the information needed for an answer appeared, how records were linked across pages, and which rules affected their interpretation. After running a set of pilot extractors on a selection of those documents and schemas, we identified incorrect or missing fields and traced each error back to the relevant pages and schema. This let us describe candidate reasoning paths a reader might have to follow, such as finding an amendment before deciding which version of a table to use. Moreover, we could predict likely errors an extractor might make if it fails to follow the entire reasoning path. For example, when a value is amended, returning the pre-amendment value would suggest that the extractor missed or misapplied the amendment.

Targeting those candidate reasoning paths, we turned those observations into candidate extraction tasks, using coding agents to produce document generators following the same method described in Section 3.3. Pilot extractors extracted each of the candidate documents, and the coding agent’s goal was to make the pilot extractor fail. After enough attempts, if a likely failure could not be induced in enough extractors, then the candidate reasoning path was rejected as not challenging enough.

At the same time, towards visual fidelity, agents gathered examples of layouts, tables, and styles of the reference documents, so we could reproduce similar diversity later in our synthetic documents. We ran pilot extractors, including coding agents and specialized extraction APIs, on the generated PDFs and their schemas. We compared their outputs with the expected answers and inspected errors on fields that depended on the element. Where possible, we computed the answer under a simpler reading and checked whether it explained the observed errors. We also checked for ambiguous instructions, wrong annotations, and rendering defects. The pilot results helped us decide which designs to keep and which to revise and test again.

### B.2 Challenging Elements

The result of the investigation in Appendix B.1 identified the following collection of elements and features which were most successful at inducing extraction difficulty. The elements and transformations below can be combined in a single document and reused across challenge groups.

Some elements create difficulty by inducing multi-hop reasoning:

- Rules. A rule tells the reader how to interpret context elsewhere in the document. In our reference documents, they are found in the form of legends, units, exclusions, and amendments, and so on. Difficulty can be increased by placing them in faraway sections during document assembly.

- Jargon. Document-specific definitions can override familiar meanings of terms, or clarify otherwise vague words. For example, in one grain trade rule, “prompt” shipment means within ten calendar days. Useful terminology is found by searching domain-specific terms, or common patterns of internal organizational jargon. To verify the difficulty, we wrote short questions about candidate terms and asked models to answer them without the governing definitions. Then, to exploit that difficulty, we created rules that would force a model to use an interpretation it is not used to.

- Aggregation. Rather than copying the value from a page, aggregation combines multiple values into a single derived value such as by counting or summing them. This is frequently found in real requests encountered by extraction services. It can be made more difficult by setting conditions on which values contribute to counts and sums (e.g., which ballots count as valid). This can be done through rules supplied by the schema or the document.

Other elements require careful visual precision to interpret:

- Handwriting. We use eight open-license handwriting-like fonts to fill in handwritten fields in synthetic table and note templates.

- Charts and maps. Extracting values from a chart or map requires precisely identifying the position of a mark relative to axis markings. We found many examples of such charts and maps in the reference documents, and developed component implementations to recreate each of them. To stay compatible with the ExtractBench task format, which has a finite set of accepted values per field, we discretize these extractions into a choice between predetermined intervals aligned with axis ticks.

- Relational diagrams. Many diagrams in real documents are relational diagrams, which use lines (edges) to show how entities (nodes) are connected. Examples of these include family trees, electrical circuits, and water networks. Relationships can be directional, or labelled with various types and quantities. We integrate these into larger multi-hop reasoning chains by introducing inferred relationships, or derived values that are conditional on relationships.

- Extreme aspect ratios. We take inspiration from document formats designed to be printed as continuous sheets, including wireline logs and railway track charts. The resulting PDFs would be several metres long if printed, so a full-page view can make the contents too small to read, while a crop can lose long-range context like axis scales.

Finally, a set of perception-related transformations can be used to create obstacles and distractions that must be handled before the document can be cleanly processed.

- Scan artifacts. The way that a document is physically materialized and digitized can make it more difficult to visually interpret a page. Faded toner, for example, can make small text hard to distinguish from the background. We recorded skew, fading, and bleed-through while inspecting reference scans. Our capture recipes simulate scanner, photocopy, fax, aging, and phone-photo effects. To ensure that text is still legible, a readability gate checks evidence-text size and contrast and reduces degradation when needed.

- Unreliable scans. A scanned PDF can contain an invisible OCR layer added by the scanner that differs from the visible page. For example, it might record a zero as the letter O, or vice versa. A system relying on the hidden text can therefore return a wrong value from an otherwise legible page. To simulate unreliable scans, we randomly substitute letters in simulated text layers with commonly mistaken alternatives that have similar glyphs.

- Page arrangement. In practice, scanned documents are assembled by humans who may introduce duplicated, rotated, misplaced, or unrelated pages by mistake. Sometimes, scanners combine multiple pages together in a single image. A reader that blindly trusts such a PDF to represent a page-by-page structure may produce incorrect extractions. We noted places in reference documents where separate subdocuments were bundled together and where page numbering restarted. Then, we reproduced these features in synthetic documents by sampling random swaps, duplications, insertions, and compositions.

### B.3 A Page at Four Stages

**Figure 12.** Four stages in generating an ECG page for a titration packet. The program lays out the page, draws traces from the data model, adds text, and applies a capture transform. Expected values come from the underlying data. Evidence annotations are added where the task provides a localized source.

*Printed label: "Figure 12". Image: `figures/fig12.png` (page 24 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (53 tokens) → `parts/fig12.md`

### B.4 Validation

We check that the rendered document supports the expected answers. Text checks compare quoted evidence with its assigned page region. For graphical readings, some checks use specially modified rendering. For example, a second wireline-log render assigns distinct colours to curves so that the requested grid-cell readings can be verified more easily.

When the printed instructions support more than one interpretation of the schema and document, we require the ground truth to accept the answers corresponding to each supported reading. Additional readings were often discovered at the pilot extractor stage of validation. The generator implementations support this by computing answers for all acceptable readings from the same underlying data model.

## C Evaluation Protocol

### C.1 Systems and Data Versions

All evaluated systems received the same PDF and schema for each document. Coding agents ran through vendor command-line tools in an isolated working directory containing those files. They could use local tools, with network access restricted to the model API, and were prompted to return the page and box supporting each value. Codex GPT-6 Astra used the highest reasoning setting, GPT-6.1 Sol the lowest, and GPT-6 Luna and GPT-6.1 Terra the medium setting; Muse Code ran Muse Ember 1.0 at the high setting; Gemini CLI ran Argon at medium thinking and Hydrogen at high thinking with vision enabled; Claude Code used medium effort for Opus 5.5, Sonnet 5.5, and Haiku 5.5. Extraction APIs received the inputs through their public interfaces with evidence enabled where available. LlamaExtract’s Agentic Plus and Agentic tiers, Datalab Accurate (with phrase-level citations), and Reducto Deep use their November 2026 releases; LlamaExtract Agentic Plus Max Effort uses the published November 2026 run; Extend Operator and Pulse Effort use the October 2026 snapshot.

The main results use a consistent three-hour execution limit per document, including retries. The selected runs include the successful repairs of the earlier one-hour Sonnet and Muse timeouts. Saved predictions are evaluated against the same answer key and scorer revision.

Failed and empty runs remain in the accuracy denominators. Completed outputs beyond three hours also score zero. The 30-minute comparison uses the same selected outputs and changes only the scoring cutoff.

### C.2 Cost and Latency

We use prices per page from the public ExtractBench Pro leaderboard. For Claude Code Haiku and Muse Code Ember, we average the recorded cost per page across documents.

Page count can understate the work required by an oversized chart. Each long chart sheet counts as one page, so its cost per page equals its cost per sheet. The most expensive sheet cost Codex GPT-6 Astra $20. Latency is recorded wall-clock time; the reported mean uses runs with a recorded duration, as specified in Table 6.

## D Detailed Results

### D.1 Grounding by Challenge

Grounding scores depend on which fields have evidence annotations. Table 5 reports these scores with box coverage for each challenge across all 18 systems. Long single pages have complete box coverage but low Grounding F1: the highest coding-agent score is 27.7%, and specialized extraction APIs reach at most 0.0%. For other challenges, the annotated fields may omit computed answers or relationships supported by several regions.

**Table 5.** Grounding F1 by challenge under the three-hour execution budget across the 81 documents with bounding-box annotations. A value is grounded when it is correct and its box overlaps an accepted box at IoU ≥ 0.5; the second header row gives the share of expected values with a box. Bold and underline mark the highest and second-highest scores in each column.

*Printed label: "Table 5".*

> **Slim view:** table (22 rows) omitted (896 tokens) → `parts/table05.md` · CSV: `tables/table05.csv`

*Data: `tables/table05.csv`*

### D.2 Latency and Execution Outcomes

Table 6 reports runtime and execution outcomes under the three-hour budget.

**Table (unnumbered).**

*Image: `figures/unnumbered2.png` (page 27 of the PDF, cropped; no caption found).*

- Minutes per document
- Runs scoring 0
- System
- Mean
- Median
- Max
- >3 hours
- Failed
- Finished
- zero F1
- Extraction APIs
- LlamaExtract Agentic Plus Max Effort
- 6.9
- 5.3
- 20
- 0
- 0
- 0
- LlamaExtract Agentic Plus
- 3.5
- 2.9
- 21
- 0
- 0
- 0
- LlamaExtract Agentic
- 3.2
- 2.7
- 11
- 0
- 0
- 0
- LlamaExtract Cost Effective
- 5.6
- 5.4
- 13
- 0
- 0
- 8
- Datalab Accurate
- 8.6
- 6.0
- 46
- 0
- 0
- 7
- Extend Operator
- 5.3
- 3.9
- 22
- 0
- 0
- 7
- Pulse Effort
- 8.2
- 6.8
- 25
- 0
- 1
- 1
- Reducto Deep
- 5.1
- 5.2
- 9
- 0
- 0
- 5
- Coding agents
- Codex GPT-6 Astra
- 9.3
- 7.4
- 31
- 0
- 0
- 0
- Codex GPT-6.1 Sol
- 6.8
- 3.6
- 46
- 0
- 0
- 1
- Codex GPT-6 Luna
- 14.0
- 11.9
- 49
- 0
- 0
- 2
- Codex GPT-6.1 Terra
- 4.3
- 3.4
- 14
- 0
- 0
- 0
- Claude Code Opus 5.5
- 17.2
- 11.8
- 59
- 0
- 0
- 0
- Claude Code Sonnet 5.5
- 14.9
- 9.8
- 57
- 0
- 0
- 1
- Claude Code Haiku 5.5
- 15.5
- 12.3
- 62
- 0
- 17
- 0
- Muse Code Ember 1.0
- 15.3
- 11.2
- 60
- 0
- 0
- 1
- Gemini CLI Argon
- 28.7
- 23.4
- 154
- 0
- 30
- 0
- Gemini CLI Hydrogen
- 20.9
- 15.9
- 75
- 0
- 0
- 12
- All
- 0
- 48
- 45

**Table 6.** Wall-clock time per document over runs with a recorded duration, and runs scoring zero: runs over three hours, execution failures, and completed runs with zero Value F1.

*Printed label: "Table 6".*

> **Slim view:** table (21 rows) omitted (706 tokens) → `parts/table06.md` · CSV: `tables/table06.csv`

*Data: `tables/table06.csv`*

**Table 7.** Scores with a 30-minute limit and the primary three-hour limit, on the same saved outputs. Bold marks a score that the limit changes.

*Printed label: "Table 7".*

> **Slim view:** table text (no cell grid detected) omitted (4 tokens) → `parts/table07.md`

### D.3 Cost by Challenge

Long single pages account for much higher per-page costs than the other challenges. On the other five groups, no evaluated configuration exceeds 19.9 cents per page. On long sheets, coding agents spend 11.1 to 1,139 cents per sheet on average; LlamaExtract Max Effort spends 332 cents and Datalab Accurate spends 40.5 cents. Tables 3 and 8 give the aggregate and per-challenge costs.

**Table 8.** Mean document-level cost per page (¢) by challenge. A long chart sheet is one page, so its column is the mean cost per sheet. Abbreviations: Interp. (Interpretation rules), Terms (Custom terminology), Aggr. (Conditional aggregation), Diagr. (Relational diagrams), Charts and maps, and Long (Long single pages).

*Printed label: "Table 8".*

> **Slim view:** table (20 rows) omitted (750 tokens) → `parts/table08.md` · CSV: `tables/table08.csv`

*Data: `tables/table08.csv`*

### D.4 Per-Document Results

The score matrix shows which documents each system completes or fails. Figure 13 groups documents by challenge and marks perfect results with white dots. Zeros include failed and empty outputs, incorrect extractions, and runs exceeding the three-hour budget. The best-to-worst gap for each document is computed across the 18 systems in the matrix, including those zeros. A document is counted as unsolved when no system achieves unrounded Value F1 of one.

The hardest documents for the panel are not uniformly hard for every system. Among the ten documents with the lowest mean Value F1 under the three-hour budget, 6 have a perfect result from at least one system, and 4 are long single pages (Table 9). The lowest best-system score among these ten is 96%, on a long time–location chart.

**Figure 13.** Per-document Value F1 under the three-hour budget across the 18 systems. Documents are grouped by challenge and ordered by mean score; systems are grouped with extraction APIs first, followed by coding agents. White dots mark documents with Value F1 equal to one.

*Printed label: "Figure 13". Image: `figures/fig13.png` (page 29 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (229 tokens) → `parts/fig13.md`

**Table 9.** Value F1 (%) on the ten documents with the lowest mean Value F1 across the 18 systems, under the three-hour budget, lowest first. Scores are rounded to whole numbers, except that a cell reads 100 only when the document is perfect. Failed runs score 0.

*Printed label: "Table 9".*

> **Slim view:** table (13 rows) omitted (980 tokens) → `parts/table09.md` · CSV: `tables/table09.csv`

*Data: `tables/table09.csv`*

## E Failure Cases

### E.1 Case Selection

The qualitative case review focuses on documents for which completed outputs disagree. For each challenge, we originally selected the three documents with the largest Value F1 spread among finished runs in the initial twelve-system snapshot. For the examples below, we inspect the outputs selected for the reported evaluation, comparing returned values with the answer key and, for coding agents, inspecting the final message. They distinguish what was returned from what the error pattern suggests.

### E.2 Examples

Interpretation rules. The reviewed outputs omit records. On the patient record, Luna returned 91 of 1,277 result rows and stated that it had included only the first weekly report. On the investor report, Reducto returned only one or two revenue rows per company where the document contains up to 52.

Custom terminology. Several errors occur on fields whose meanings are defined locally. On the import-duty rec-onciliation, one reviewed Codex output matched the ordinary reading rather than the packet’s definition, while Sol returned null for every duty and refund field. On the spread-betting account, Luna stated that the settlement schedule and definitions appendix were absent and left the computed fields null. Sol’s race points were wrong by exactly one on 29 of 58 lines, consistent with substituting decimal odds for odds to one. On the subscription-seat review, Reducto classified three unpaid order forms as paid. These patterns locate the errors without proving which definitions a system read.

Conditional aggregation. Incorrect totals reflect both rule application and transcription problems. In the election packet, short ballots belong in the district total but not the valid-ballot count. Sol assigned between 1,816 and 2,573 additional ballots to the valid category in every district. On the library-aid claim, Luna matched neither the defined count nor the simplified count. It also misread a month code in the scan. On the engine-utilization return, Sol overcounted cycles in every month, consistent with missing exclusions.

Relational diagrams. The reviewed outputs leave diagram-dependent fields unanswered. On the HVAC balancing report, Luna left all 72 per-floor values null and stated that it could not resolve the totals from the diagram. On the fiber-splice record, Extend listed every circuit but returned null for splice counts, losses, and lengths.

Charts and maps. The reviewed chart cases contain incorrect readings or selections, but their causes are not always identifiable. On the tower-coverage credit, Sol’s zone counts disagree with the expected counts from the coverage map. These patterns suggest chart or map-reading errors but were not all verified through page inspection.

Long single pages. Empty outputs can arise from both provider restrictions and unsuccessful extraction. Datalab rejected two reviewed sheets because their width exceeded 7,200 pixels and returned null for every value on the third, while Extend completed all seven sheets without a reported execution error but returned only null values. These outcomes all receive zero, but a provider rejection is distinct from an incorrect reading of an accepted input.

## F Additional Analyses

### F.1 Document-Level Score Distributions

For several strong extractors, per-document Value F1 scores cluster near 100%, with a long left tail of low-scoring documents (Figure 14, left). For example, Gemini CLI Argon has a median Value F1 of 93.1% but a mean of 61.8%.

**Figure 14.** Left: Percentage of documents meeting each Value F1 threshold; the remaining systems appear in gray. Right: Oracle scores as systems are added greedily to maximize additional perfect-document coverage, breaking ties by oracle mean Value F1. Both panels use all 100 documents under the three-hour budget.

*Printed label: "Figure 14". Image: `figures/fig14.png` (page 32 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (206 tokens) → `parts/fig14.md`

### F.2 System Complementarity and Oracle Coverage

Figure 15 compares per-document Value F1 across systems, grouped by extractor type. We consider an oracle that routes each document to the best-performing system in a selected set. Adding systems greedily increases perfect-document coverage from 61% with one system to 79% with two and 84% with three (Figure 14, right). Across all 18 systems, at least one extractor is perfect on 91% of documents.

### F.3 Reasoning-Effort Scaling

We compare Low, Medium, and Extra High effort on all 100 documents using a one-hour execution budget (Table 10). Raising effort from Low to Extra High improves Value F1 for all three models (one-sided paired Wilcoxon, p < 0.001), while increasing known spending and median latency. Even at Extra High, no configuration exceeds 64% perfect documents.

**Figure 15.** Spearman correlation of per-document Value F1 across all 18 systems. Orange labels identify extraction APIs; teal labels identify coding agents. Lines separate the two groups.

*Printed label: "Figure 15". Image: `figures/fig15.png` (page 33 of the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*

> **Extraction note:** no transcription written for this figure yet.

> **Slim view:** figure text omitted (317 tokens) → `parts/fig15.md`

**Table 10.** Reasoning effort on all 100 documents, with a one-hour execution budget per document. Failures score zero. Value F1 intervals use 10,000 paired document-bootstrap resamples. Cost is the mean document-level cost per page.

*Printed label: "Table 10".*

> **Slim view:** table (9 rows) omitted (363 tokens) → `parts/table10.md` · CSV: `tables/table10.csv`

*Data: `tables/table10.csv`*
