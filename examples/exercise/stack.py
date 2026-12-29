"""Exercise: implement a stack of page names.

The last page added must be the first page removed.
A page can appear many times. Keep each visit separately.
All method bodies are initially unimplemented.
"""


class History:
    """A stack of recently visited pages."""

    def __init__(self):
        """Create an empty stack."""
        self.pages: list[str] = []

    def push(self, page: str) -> None:
        """Push a page onto the stack."""
        self.pages.append(page)

    def pop(self) -> str:
        """Remove and return the top page. Raise IndexError if empty."""
        raise NotImplementedError

    def __len__(self) -> int:
        """Return the number of visits."""
        return len(self.pages)


if __name__ == "__main__":
    history = History()
    history.push("Home")
    history.push("Docs")
    print(len(history))  # 2
    print(history.pop())  # Docs
    print(history.pop())  # Home
