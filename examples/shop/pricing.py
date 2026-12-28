"""商品价格计算。"""

TAX_RATE: float = 0.08


def subtotal(price: float, quantity: int = 1) -> float:
    """计算商品的税前总价。"""
    return price * quantity


class Calculator:
    def total(self, amount: float) -> float:
        """计算含税金额。"""
        return amount * (1 + TAX_RATE)


class Cart(Calculator):
    """保存购物车中的商品并计算应付金额。"""

    def __init__(self, price: float):
        self.price = price

    def checkout(self, quantity: int = 1) -> float:
        """结算指定数量的商品，返回含税总价。"""
        amount = subtotal(self.price, quantity)
        return self.total(amount)
