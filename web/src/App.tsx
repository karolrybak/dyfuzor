import { useState } from "react"
import { Panel } from "./Panel.tsx"
import { Scene } from "./Scene.tsx"

type View = "tools" | "scene"

export function App() {
	const [view, setView] = useState<View>("tools")
	return (
		<div className="shell">
			<nav className="tabs">
				<strong>dyfuzor</strong>
				<button
					type="button"
					className={view === "tools" ? "active" : ""}
					onClick={() => setView("tools")}
				>
					Tools
				</button>
				<button
					type="button"
					className={view === "scene" ? "active" : ""}
					onClick={() => setView("scene")}
				>
					Scene
				</button>
			</nav>
			{view === "scene" ? (
				<Scene />
			) : (
				<div className="panel-wrap">
					<Panel />
				</div>
			)}
		</div>
	)
}
