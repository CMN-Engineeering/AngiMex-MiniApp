const products = "{'Gạo test':1,'Angimex Gạo Thượng Hạng ':1,'Angimex Gạo Thơm Hương Jasmine':1}";

const parseProducts = (value) => {
    if (typeof value !== "string") {
        return value;
    }

    const json = value.replace(/'/g, '"');
    return JSON.parse(json);
};

const parsedProducts = parseProducts(products);

const formatted = Object.entries(parsedProducts)
    .map(([product, amount]) => `${product.trim()} : ${amount}`)
    .join("\n");

console.log(formatted);