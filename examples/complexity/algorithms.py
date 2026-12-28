"""把光标放进任意函数，从 CodeAtlas 菜单打开复杂度分析。"""


def collect_matches(rows: list[list[int]], limit: int) -> list[int]:
    matches = []
    for row in rows:
        for value in row:
            if value >= limit:
                matches.append(value)
    return matches


def count_matches(rows: list[list[int]], limit: int) -> int:
    count = 0
    for row in rows:
        for value in row:
            if value >= limit:
                count += 1
    return count


def sorted_squares(values: list[int]) -> list[int]:
    squares = [value * value for value in values]
    return sorted(squares)


def binary_search(values: list[int], target: int) -> int:
    left, right = 0, len(values) - 1
    while left <= right:
        middle = (left + right) // 2
        if values[middle] == target:
            return middle
        if values[middle] < target:
            left = middle + 1
        else:
            right = middle - 1
    return -1


def fibonacci(n: int) -> int:
    if n < 2:
        return n
    return fibonacci(n - 1) + fibonacci(n - 2)
