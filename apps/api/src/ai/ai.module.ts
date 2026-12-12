import { Module } from "@nestjs/common"
import { AIService } from "./ai.service"
import { AiController } from "./ai.controller"

@Module({
  controllers: [AiController],
  providers: [AIService],
  exports: [AIService],
})
export class AIModule {}
