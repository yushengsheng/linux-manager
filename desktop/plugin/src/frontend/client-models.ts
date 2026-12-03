export function clientModelChoices(
  client: string,
  models: string[],
): { choices: string[]; preferred: string } {
  const choices =
    client === "claude"
      ? models.filter((model) => model.toLowerCase().includes("claude"))
      : models;
  return {
    choices,
    preferred:
      client === "claude"
        ? choices[0] || ""
        : choices.find((model) => model.toLowerCase().includes("gpt")) ||
          choices[0] ||
          "",
  };
}
