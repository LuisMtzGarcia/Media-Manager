export function extractChoices(text) {
  const choices = [];
  const seen = new Set();
  const add = (label, value) => {
    if (seen.has(value)) return;
    seen.add(value);
    choices.push({ label, value });
  };
  for (const line of String(text).split("\n")) {
    const match = line.match(/^\s*(\d{1,3})\.\s+(.+)$/);
    if (match) add(`${match[1]}. ${match[2].trim()}`, match[1]);
  }
  if (/reply\s+(?:with\s+a\s+number|yes|a\s+number)|reply\s+yes/i.test(text)) {
    add("Yes", "yes");
  }
  if (/\bcancel\b/i.test(text) && /reply|selection|choose/i.test(text)) {
    add("Cancel", "cancel");
  }
  return choices;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function renderMessages(container, messages, onChoice) {
  const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  container.replaceChildren();
  for (const message of messages) {
    const article = document.createElement("article");
    article.className = `message ${message.direction === "in" ? "in" : "out"}`;
    article.dataset.id = String(message.id);
    const body = document.createElement("p");
    body.className = "body";
    body.textContent = message.body;
    article.append(body);
    if (message.direction === "out") {
      const choices = extractChoices(message.body);
      if (choices.length) {
        const group = document.createElement("div");
        group.className = "choices";
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", "Reply choices");
        for (const choice of choices) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "choice";
          button.textContent = choice.label;
          button.setAttribute("aria-label", `Send ${choice.value}: ${choice.label}`);
          button.addEventListener("click", () => onChoice(choice.value));
          group.append(button);
        }
        article.append(group);
      }
    }
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = formatTime(message.created);
    article.append(meta);
    container.append(article);
  }
  if (nearBottom) container.scrollTop = container.scrollHeight;
}
