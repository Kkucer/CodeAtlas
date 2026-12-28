"""CodeAtlas 测试练习。quote 故意写错了一个边界条件，请用用例找出来。"""


def quote(quantity: int, price: float = 10.0) -> dict:
    """满 10 件打九折，数量必须为正。

    >>> quote(2)
    {'items': 2, 'payment': {'total': 20.0}}
    >>> quote(10)
    {'items': 10, 'payment': {'total': 90.0}}
    >>> quote(0)
    Traceback (most recent call last):
        ...
    ValueError: 数量必须为正
    """
    if quantity <= 0:
        raise ValueError("数量必须为正")
    rate = 0.9 if quantity > 10 else 1.0
    total = round(quantity * price * rate, 2)
    return {"items": quantity, "payment": {"total": total}}


def quote_reference(quantity: int, price: float = 10.0) -> dict:
    """独立计算预期金额，可在“更多测试操作”中选作参考函数。"""
    if quantity < 1:
        raise ValueError("数量必须为正")
    total = quantity * price
    if quantity >= 10:
        total *= 0.9
    return {"items": quantity, "payment": {"total": round(total, 2)}}


class Basket:
    def __init__(self, unit_price: float):
        self.unit_price = unit_price

    def total(self, quantity: int) -> float:
        """计算购物篮总价。

        >>> Basket(6.0).total(3)
        18.0
        """
        return quote(quantity, self.unit_price)["payment"]["total"]
