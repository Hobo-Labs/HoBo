const followsChanges = {
	model: "HuggingFaceTB/SmolLM2-360M-Instruct",
	revision: "a10cc1512eabd3dde888204e902eca88bddb4951",
};
const fitsLowMemory = {
	model: "HuggingFaceTB/SmolLM2-135M-Instruct",
	revision: "12fd25f77366fa6b3b4b768ec3050bf629380bac",
};

export const bundledModel = (deviceMemoryGb = 8) =>
	deviceMemoryGb < 8 ? fitsLowMemory : followsChanges;
