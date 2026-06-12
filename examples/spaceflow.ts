import { generate, ideogramPrompt, text } from "../src/index.ts"

// The SpaceFlow logo, built with the typed Ideogram prompt builder.
const prompt = ideogramPrompt({
	highLevel:
		"A minimalist and futuristic stylized logo for 'SpaceFlow' centered on a solid dark " +
		"background. The final letter 'w' is creatively stylized to look like a sleek, " +
		"aerodynamic spaceship blasting off into the distance.",
	style: {
		aesthetics: "Minimalist, futuristic, clean, high-tech, modern graphic design, vector logo",
		lighting: "Subtle neon glowing accents, bright thruster glow, clean high contrast",
		medium: "Digital graphic illustration",
		art_style: "Minimalist vector logo art, sci-fi branding",
		color_palette: ["#0A0B10", "#FFFFFF", "#00F0FF", "#0072FF", "#FF3B30"],
	},
	background:
		"A solid, clean deep space black background with a very subtle, soft radial gradient of " +
		"deep blue in the center to make the logo pop.",
	elements: [
		text(
			"SpaceFlow",
			"The stylized logo text 'SpaceFlow'. The characters 'SpaceFlo' are in a clean, modern, " +
				"white, geometric sans-serif font. The final letter 'w' is transformed into a sleek, " +
				"upward-pointing minimalist spaceship vector, with a glowing cyan and orange thruster " +
				"trail emerging from its base.",
			{
				bbox: [380, 100, 620, 900],
				colorPalette: ["#FFFFFF", "#00F0FF", "#0072FF", "#FF3B30"],
			},
		),
	],
})

const result = await generate({
	model: "ideogram4-q4",
	prompt,
	width: 1024,
	height: 1024,
	seed: 42,
	output: "spaceflow.png",
	onLog: (chunk) => process.stderr.write(chunk),
})

console.log(`\n✓ ${result.outputPath}  (seed ${result.seed}, ${result.totalSec}s total)`)
