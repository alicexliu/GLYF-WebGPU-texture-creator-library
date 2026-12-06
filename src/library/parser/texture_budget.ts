export class TextureBudgetExceededError extends Error {}

export class TextureBudget {
    private usedBytes = 0;

    constructor(private limitBytes = Infinity) {
        this.setLimit(limitBytes);
    }

    get limit() {
        return this.limitBytes;
    }
    
    get used() {
        return this.usedBytes;
    }

    setLimit(limit: number): void {
        if (!(limit >= 0)) {
            throw new RangeError("Invalid texture memory limit");
        }
        if (limit < this.usedBytes) {
            throw new TextureBudgetExceededError("New limit is below current texture usage");
        }
        this.limitBytes = limit;
    }

    ensureAvailable(bytes: number): void {
        if (this.usedBytes + bytes > this.limitBytes) {
            throw new TextureBudgetExceededError("Texture memory limit exceeded");
        }
    }

    reserve(bytes: number): void {
        this.ensureAvailable(bytes);
        this.usedBytes += bytes;
    }

    release(bytes: number): void {
        this.usedBytes -= bytes;
    }
}